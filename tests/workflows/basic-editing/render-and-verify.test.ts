import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import {
  createFramekitRenderPlan,
  createFramekitRenderRequest,
  createFramekitRenderResult,
  renderAndVerifyFramekitProject,
  reverifyBriefArtifactObservation,
  type FramekitRenderArtifactVerifier,
  type FramekitRenderParameters,
  type TimelineIr,
} from "@framekit/runtime";
import { FfmpegRenderVerifier, FfmpegTimelineRenderer, inspectSourceSignal, readMusicLevels } from "../../../adapters/headless/typescript/src/index.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = process.cwd();

test("render-and-verify returns verified provenance and independent artifact metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-and-verify-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], {
      cwd: repositoryRoot,
      env: process.env,
    });
    const timeline = await fixtureTimeline(directory);
    const parameters = renderParameters(join(directory, "verified.mp4"));
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters,
    });
    const outcome = await renderAndVerifyFramekitProject(
      request,
      new FfmpegTimelineRenderer({ ffmpegPath: process.env.FFMPEG_BIN || "ffmpeg" }),
      new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }),
      {
        semanticAssertions: [{
          name: "fixture-semantics",
          verify: async ({ plan, artifact }) => {
            const earlyFrame = await frameAt(artifact.path, 0.25, directory, "semantic-early");
            const early = ppmPixel(earlyFrame, 160, 120);
            const transformedEdge = ppmPixel(earlyFrame, 10, 10);
            const transition = ppmPixel(await frameAt(artifact.path, 0.9, directory, "semantic-transition"), 160, 120);
            const late = ppmPixel(await frameAt(artifact.path, 1.2, directory, "semantic-late"), 10, 160);
            const titleFrame = await frameAt(artifact.path, 0.25, directory, "semantic-title");
            const noTitleFrame = await frameAt(artifact.path, 0.75, directory, "semantic-no-title");
            const sourceVolume = await meanVolume(join(directory, "fixture-red-440hz.mp4"));
            const outputVolume = await meanVolume(artifact.path);
            const pixelsAndAudioPass = early.r > 150 && early.b < 80
              && transformedEdge.r < 20 && transformedEdge.g < 20 && transformedEdge.b < 20
              && transition.r > 20 && transition.b > 20
              && late.b > 150 && late.r < 80
              && countBrightPixels(titleFrame, 80, 240, 40, 140) > countBrightPixels(noTitleFrame, 80, 240, 40, 140) + 5
              && Math.abs((outputVolume - sourceVolume) - (6 - 3.0103)) < 1.5;
            return {
            name: "fixture-semantics",
            passed: plan.timeline.sequence.occurrences.map(({ id }) => id).join(",") === "occurrence-red,occurrence-blue"
              && plan.timeline.sequence.transitions?.[0]?.id === "transition-red-blue"
              && artifact.durationSeconds > 1.95
              && pixelsAndAudioPass,
              detail: "canonical fixture ordering plus rendered pixels, transform padding, title window, cross-dissolve, and audio gain are verified",
            };
          },
        }],
      },
    );
    assert.equal(outcome.status, "passed");
    assert.equal(outcome.render?.projectRevision.id, timeline.revision.id);
    assert.match(outcome.render?.planDigest ?? "", /^[a-f0-9]{64}$/);
    assert.equal(outcome.verification?.artifact?.width, 320);
    assert.equal(outcome.verification?.artifact?.height, 180);
    assert.match(outcome.verification?.artifact?.fileDigest ?? "", /^[a-f0-9]{64}$/);
    assert.equal(outcome.verification?.checks.every(({ passed }) => passed), true);
    const verifier = new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" });
    const observed = await reverifyBriefArtifactObservation(outcome, verifier);
    assert.ok(observed);
    const changing = structuredClone(outcome);
    const duringVerification = { verify: async (plan: Parameters<typeof verifier.verify>[0], render: Parameters<typeof verifier.verify>[1]) => {
      changing.plan!.target.sequenceId = "changed-during-verification";
      return verifier.verify(plan, render);
    } };
    assert.deepEqual(await reverifyBriefArtifactObservation(changing, duringVerification), observed);
    assert.equal(observed.fileDigest, outcome.verification?.artifact?.fileDigest);
    assert.deepEqual(observed.revision, timeline.revision);
    assert.equal(await reverifyBriefArtifactObservation({ ...outcome, status: "failed" }, verifier), undefined);
    const malformedRevision = structuredClone(outcome);
    malformedRevision.plan!.projectRevision = { id: "", sequence: -1, timestamp: "" };
    malformedRevision.render!.projectRevision = structuredClone(malformedRevision.plan!.projectRevision);
    const matchingVerifier = { verify: async () => structuredClone(outcome.verification!) };
    assert.equal(await reverifyBriefArtifactObservation(malformedRevision, matchingVerifier), undefined);
    const changed = structuredClone(outcome);
    changed.render!.planDigest = "wrong";
    assert.equal(await reverifyBriefArtifactObservation(changed, verifier), undefined);
    const missingCheck = structuredClone(outcome);
    missingCheck.verification!.checks = missingCheck.verification!.checks.filter((check) => check.name !== "output-stability");
    assert.equal(await reverifyBriefArtifactObservation(missingCheck, verifier), undefined);
    const missingFrameCount = structuredClone(outcome);
    missingFrameCount.verification!.checks = missingFrameCount.verification!.checks.filter((check) => check.name !== "frame-count");
    assert.equal(await reverifyBriefArtifactObservation(missingFrameCount, verifier), undefined,
      "a render without the original decoded frame-count evidence cannot support conformance");
    const noFrameCountVerifier = { verify: async () => structuredClone(missingFrameCount.verification!) };
    assert.equal(await reverifyBriefArtifactObservation(outcome, noFrameCountVerifier), undefined,
      "reverification must also supply the decoded frame-count check");
    const duplicateFrameCount = structuredClone(outcome);
    duplicateFrameCount.verification!.checks.push(structuredClone(duplicateFrameCount.verification!.checks.find((check) => check.name === "frame-count")!));
    assert.equal(await reverifyBriefArtifactObservation(duplicateFrameCount, verifier), undefined,
      "ambiguous duplicate decoded frame-count checks cannot support conformance");
    const forgedFrameCount = structuredClone(outcome);
    const forgedCount = forgedFrameCount.verification!.checks.find((check) => check.name === "frame-count")!;
    forgedCount.expected = 2; forgedCount.observed = 2; forgedCount.passed = true;
    const matchingForgedVerifier = { verify: async () => structuredClone(forgedFrameCount.verification!) };
    assert.equal(await reverifyBriefArtifactObservation(forgedFrameCount, matchingForgedVerifier), undefined,
      "a passed count must still match the requested frame rate and canonical duration");
    for (const [observedFrames, allowed] of [[59, false], [61, false], [58, false], [62, false]] as const) {
      const candidate = structuredClone(outcome);
      candidate.verification!.checks.find((check) => check.name === "frame-count")!.observed = observedFrames;
      const matching = { verify: async () => structuredClone(candidate.verification!) };
      assert.equal(Boolean(await reverifyBriefArtifactObservation(candidate, matching)), allowed, `decoded count ${observedFrames}`);
    }
    for (const invalid of [undefined, "60", 0, -1, 60.5, Number.NaN]) {
      const candidate = structuredClone(outcome);
      candidate.verification!.checks.find((check) => check.name === "frame-count")!.observed = invalid;
      const matching = { verify: async () => structuredClone(candidate.verification!) };
      assert.equal(await reverifyBriefArtifactObservation(candidate, matching), undefined, `invalid decoded count ${invalid}`);
    }
    const wrongExpectation = structuredClone(outcome);
    wrongExpectation.verification!.checks.find((check) => check.name === "frame-count")!.expected = 2;
    assert.equal(await reverifyBriefArtifactObservation(wrongExpectation, { verify: async () => structuredClone(wrongExpectation.verification!) }), undefined);
    const changedArtifact = structuredClone(outcome);
    changedArtifact.verification!.artifact!.fileDigest = "f".repeat(64);
    assert.equal(await reverifyBriefArtifactObservation(changedArtifact, verifier), undefined);
    const changedTarget = structuredClone(outcome);
    changedTarget.render!.target.sequenceId = "other";
    assert.equal(await reverifyBriefArtifactObservation(changedTarget, verifier), undefined);
    const rewrittenTarget = structuredClone(outcome);
    rewrittenTarget.plan!.target.sequenceId = "other";
    rewrittenTarget.render!.target.sequenceId = "other";
    assert.equal(await reverifyBriefArtifactObservation(rewrittenTarget, verifier), undefined,
      "matching target changes must not reuse the original render-plan digest");
    const rewrittenTimeline = structuredClone(outcome);
    rewrittenTimeline.plan!.timeline.sequence.occurrences[0]!.name = "changed after render";
    assert.equal(await reverifyBriefArtifactObservation(rewrittenTimeline, verifier), undefined,
      "changed timeline contents must not reuse the original render-plan digest");
    const contradictoryCheck = structuredClone(outcome);
    contradictoryCheck.verification!.checks.push({ name: "dimensions", passed: false, detail: "contradiction" });
    assert.equal(await reverifyBriefArtifactObservation(contradictoryCheck, verifier), undefined);

    const rangedFrame = await frameAt(outcome.verification!.artifact!.path, 1.1, directory, "range-selected");
    const unrangedTimeline = structuredClone(timeline);
    unrangedTimeline.sequence.occurrences[1]!.sourceStartTime = { value: "1", timescale: "4" };
    const unrangedParameters = renderParameters(join(directory, "unranged.mp4"));
    const unrangedRequest = createFramekitRenderRequest({
      timeline: unrangedTimeline,
      target: { projectId: unrangedTimeline.project.id, sequenceId: unrangedTimeline.sequence.id },
      parameters: unrangedParameters,
    });
    const unrangedRenderer = new FfmpegTimelineRenderer({ ffmpegPath: process.env.FFMPEG_BIN || "ffmpeg" });
    const unrangedPlan = createFramekitRenderPlan(unrangedRequest, unrangedRenderer.capabilities(unrangedRequest));
    await unrangedRenderer.render(unrangedPlan);
    const unrangedFrame = await frameAt(unrangedParameters.outputPath, 1.1, directory, "range-ignored");
    assert.notEqual(frameDigest(rangedFrame), frameDigest(unrangedFrame), "sourceStartTime must change the verified artifact segment");
    const fractionalRequest = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: { ...renderParameters(join(directory, "fractional.mp4")), frameRate: { value: "30000", timescale: "1001" } } });
    const fractionalOutcome = await renderAndVerifyFramekitProject(fractionalRequest, new FfmpegTimelineRenderer(), verifier);
    assert.equal(fractionalOutcome.status, "passed");
    assert.ok(await reverifyBriefArtifactObservation(fractionalOutcome, verifier), "fractional-rate decoded counts remain valid");
    await appendFile(outcome.verification!.artifact!.path, "changed after verification");
    assert.equal(await reverifyBriefArtifactObservation(outcome, verifier), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("render-and-verify accepts 44.1 kHz source audio normalized to 48 kHz", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-44100-"));
  try {
    const sourcePath = join(directory, "source-44100.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=2",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1",
      "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", sourcePath,
    ], { cwd: repositoryRoot, env: process.env });
    const timeline = minimalTimeline();
    timeline.sequence.occurrences[0]!.durationTime = { value: "2", timescale: "1" };
    timeline.resources = [fixtureResource("media-source", sourcePath, await digest(sourcePath), 44_100)];
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(join(directory, "rendered.mp4")),
    });
    const renderer = new FfmpegTimelineRenderer({ ffmpegPath: process.env.FFMPEG_BIN || "ffmpeg" });
    const verifier = new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" });
    const outcome = await renderAndVerifyFramekitProject(request, renderer, verifier);
    assert.equal(outcome.status, "passed", JSON.stringify(outcome.verification?.checks));
    const audio = outcome.verification?.artifact?.streams.find((stream) => stream.kind === "audio");
    assert.equal(audio?.sampleRate, 48_000);
    assert.equal(audio?.channels, 1);
    assert.equal(audio?.codec, "aac");
    assert.deepEqual(outcome.verification?.checks.find((check) => check.name === "audio-stream")?.expected, {
      sampleRate: 48_000,
      channels: 1,
      codec: "aac",
    });
    const sourceRequest = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(sourcePath),
    });
    const sourcePlan = createFramekitRenderPlan(sourceRequest, renderer.capabilities(sourceRequest));
    const sourceAsOutput = createFramekitRenderResult(sourcePlan, { path: sourcePath, format: "mp4" });
    const wrongRate = await verifier.verify(sourcePlan, sourceAsOutput);
    const wrongRateAudio = wrongRate.checks.find((check) => check.name === "audio-stream");
    assert.equal(wrongRate.status, "failed", "an actual 44.1 kHz output must still fail verification");
    assert.equal(wrongRateAudio?.passed, false);
    assert.equal((wrongRateAudio?.observed as { sample_rate?: string }).sample_rate, "44100");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("render-and-verify does not report provider success when independent verification fails", async () => {
  const timeline = minimalTimeline();
  const request = createFramekitRenderRequest({
    timeline,
    target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
    parameters: renderParameters("/tmp/render-and-verify.mp4"),
  });
  const verifier: FramekitRenderArtifactVerifier = {
    async verify() {
      return {
        status: "failed",
        checks: [{ name: "fixture-check", passed: false, detail: "fixture assertion failed" }],
        error: { code: "RENDER_SEMANTICS_FAILED", message: "fixture assertion failed" },
      };
    },
  };
  const provider = {
    id: "fixture-provider",
    version: "1",
    capabilities: () => ({ renderer: { id: "fixture-provider", version: "1" }, features: { "local-media": "supported" as const, "structural-edits": "supported" as const } }),
    async render(plan: Parameters<typeof createFramekitRenderResult>[0]) {
      return createFramekitRenderResult(plan, { path: plan.parameters.outputPath, format: plan.parameters.format });
    },
  };
  const outcome = await renderAndVerifyFramekitProject(request, provider, verifier);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.render?.status, "rendered");
  assert.equal(outcome.verification?.status, "failed");
});

test("render-and-verify rejects a passed verification without artifact metadata", async () => {
  const timeline = minimalTimeline();
  const request = createFramekitRenderRequest({
    timeline,
    target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
    parameters: renderParameters("/tmp/render-and-verify-contract.mp4"),
  });
  const provider = {
    id: "fixture-provider",
    version: "1",
    capabilities: () => ({ renderer: { id: "fixture-provider", version: "1" }, features: { "local-media": "supported" as const, "structural-edits": "supported" as const } }),
    async render(plan: Parameters<typeof createFramekitRenderResult>[0]) {
      return createFramekitRenderResult(plan, { path: plan.parameters.outputPath, format: plan.parameters.format });
    },
  };
  const outcome = await renderAndVerifyFramekitProject(request, provider, { verify: async () => ({ status: "passed", checks: [] }) });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.verification?.error?.code, "RENDER_VERIFICATION_CONTRACT_INVALID");
});

test("ffprobe verifier treats missing output as failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-verifier-missing-"));
  try {
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(join(directory, "missing.mp4")),
    });
    const capabilities = { renderer: { id: "fixture-provider", version: "1" }, features: { "local-media": "supported" as const, "structural-edits": "supported" as const } };
    const plan = createFramekitRenderPlan(request, capabilities);
    const result = createFramekitRenderResult(plan, { path: plan.parameters.outputPath, format: plan.parameters.format });
    const verification = await new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }).verify(plan, result);
    assert.equal(verification.status, "failed");
    assert.equal(verification.error?.code, "RENDER_OUTPUT_MISSING");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ffprobe verifier requires canonical audio streams", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-verifier-audio-"));
  try {
    const outputPath = join(directory, "video-only.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", outputPath,
    ], { cwd: repositoryRoot, env: process.env });
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(outputPath),
    });
    const capabilities = { renderer: { id: "fixture-provider", version: "1" }, features: { "local-media": "supported" as const, "structural-edits": "supported" as const } };
    const plan = createFramekitRenderPlan(request, capabilities);
    const result = createFramekitRenderResult(plan, { path: outputPath, format: plan.parameters.format });
    const verification = await new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }).verify(plan, result);
    assert.equal(verification.status, "failed");
    assert.equal(verification.checks.find((check) => check.name === "audio-stream")?.passed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ffprobe verifier accepts renderer audio resampling", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-verifier-resampled-audio-"));
  try {
    const outputPath = join(directory, "resampled-audio.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=22050:duration=1",
      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "1", "-shortest", outputPath,
    ], { cwd: repositoryRoot, env: process.env });
    const timeline = minimalTimeline();
    timeline.sequence.durationTime = { value: "1", timescale: "1" };
    timeline.resources[0]!.metadata!.streams[1]!.sampleRate = 22_050;
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(outputPath),
    });
    const plan = createFramekitRenderPlan(request, {
      renderer: { id: "ffmpeg-headless", version: "1" },
      features: { "local-media": "supported", "structural-edits": "supported" },
    });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: plan.parameters.format });
    const verification = await new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }).verify(plan, result);
    assert.equal(verification.status, "passed");
    assert.equal(verification.artifact?.streams.find((stream) => stream.kind === "audio")?.sampleRate, 48_000);

    const otherProviderPlan = createFramekitRenderPlan(request, {
      renderer: { id: "fixture-provider", version: "1" },
      features: { "local-media": "supported", "structural-edits": "supported" },
    });
    const otherProviderResult = createFramekitRenderResult(otherProviderPlan, { path: outputPath, format: otherProviderPlan.parameters.format });
    const otherProviderVerification = await new FfmpegRenderVerifier({ ffprobePath: process.env.FFPROBE_BIN || "ffprobe" }).verify(otherProviderPlan, otherProviderResult);
    assert.equal(otherProviderVerification.status, "failed", "other renderers retain the source metadata expectation");
    assert.deepEqual(otherProviderVerification.checks.find((check) => check.name === "audio-stream")?.expected, {
      sampleRate: 22_050,
      channels: 1,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("render verification measures decoded mix true peak", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-peak-"));
  try {
    for (const [name, gain, expected] of [["hot", 7.2, false], ["safe", 1, true], ["silent", 0, true]] as const) {
      const path = join(directory, `${name}.mp4`);
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-filter_complex", `[1:a]volume=${gain},asplit=2[a][b];[a][b]amix=inputs=2:normalize=0[mix]`,
        "-map", "0:v:0", "-map", "[mix]", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
      ], { cwd: repositoryRoot, env: process.env });
      const timeline = minimalTimeline();
      const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: renderParameters(path) });
      const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
      const result = createFramekitRenderResult(plan, { path, format: "mp4" });
      const verification = await new FfmpegRenderVerifier().verify(plan, result);
      const check = verification.checks.find((item) => item.name === "audio-true-peak");
      assert.equal(check?.passed, expected, `${name}: ${JSON.stringify(verification)}`);
      assert.equal(verification.status, expected ? "passed" : "failed");
      if (!expected) assert.match(check!.detail, /peak|gain/i);
      if (name === "safe") {
        const unavailable = await new FfmpegRenderVerifier({ ffmpegPath: join(directory, "missing-ffmpeg") }).verify(plan, result);
        assert.equal(unavailable.status, "failed");
        assert.match(unavailable.checks.find((item) => item.name === "audio-true-peak")!.detail, /could not measure/);
        const detail = unavailable.checks.find((item) => item.name === "audio-true-peak")!.detail;
        assert.match(detail, /DEPENDENCY_MISSING:.*ffmpeg/);
        assert.doesNotMatch(detail, /ENOENT|spawn/);
        const missingProbe = await new FfmpegRenderVerifier({ ffprobePath: join(directory, "missing-ffprobe") }).verify(plan, result);
        assert.equal(missingProbe.status, "unavailable");
        assert.equal(missingProbe.error?.code, "DEPENDENCY_MISSING");
        assert.match(missingProbe.error!.message, /ffprobe.*install/i);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verification rejects a fully black replacement of a bright source but permits intended black", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-black-source-check-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: repositoryRoot, env: process.env });
    const source = join(directory, "fixture-red-440hz.mp4");
    const black = join(directory, "black.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill", "-c:v", "libx264", "-c:a", "copy", black]);
    const makePlan = async (sourcePath: string, outputPath: string, seconds = 2, sourceStart = 0) => {
      const timeline = minimalTimeline();
      timeline.sequence.durationTime = { value: String(seconds), timescale: "1" };
      timeline.sequence.occurrences[0]!.durationTime = { value: String(seconds), timescale: "1" };
      timeline.sequence.occurrences[0]!.sourceStartTime = { value: String(sourceStart), timescale: "1" };
      timeline.resources = [fixtureResource("media-source", sourcePath, await digest(sourcePath))];
      timeline.resources[0]!.metadata!.durationTime = { value: String(Math.max(2, seconds + sourceStart)), timescale: "1" };
      const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: renderParameters(outputPath) });
      return createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    };
    const verifier = new FfmpegRenderVerifier();
    const badPlan = await makePlan(source, black);
    const bad = await verifier.verify(badPlan, createFramekitRenderResult(badPlan, { path: black, format: "mp4" }));
    assert.equal(bad.status, "failed");
    assert.equal(bad.checks.find((check) => check.name === "unexpected-black")?.passed, false);
    if (process.platform !== "win32") {
      const replacedSource = join(directory, "replaced-source.mp4");
      await copyFile(source, replacedSource);
      const replacedPlan = await makePlan(replacedSource, black);
      await rm(replacedSource);
      await execFileAsync("mkfifo", [replacedSource]);
      const replaced = await verifier.verify(replacedPlan, createFramekitRenderResult(replacedPlan, { path: black, format: "mp4" }));
      assert.equal(replaced.status, "unavailable", "a source replaced by a FIFO must not block verification");
    }
    const blackTail = join(directory, "red-then-black.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=gte(t\\,1)", "-c:v", "libx264", "-c:a", "copy", blackTail]);
    const tailPlan = await makePlan(source, blackTail);
    const tail = await verifier.verify(tailPlan, createFramekitRenderResult(tailPlan, { path: blackTail, format: "mp4" }));
    assert.equal(tail.status, "failed", "a black tail replacing a bright source interval must fail");
    assert.equal(tail.checks.find((check) => check.name === "unexpected-black")?.passed, false);
    const intendedTailPlan = await makePlan(blackTail, blackTail);
    const intendedTail = await verifier.verify(intendedTailPlan, createFramekitRenderResult(intendedTailPlan, { path: blackTail, format: "mp4" }));
    assert.equal(intendedTail.status, "passed", "a black tail present in the source must remain valid");
    const shortClosed = join(directory, "short-closed-black.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=between(n\\,54\\,58)", "-c:v", "libx264", "-c:a", "copy", shortClosed]);
    const shortClosedPlan = await makePlan(source, shortClosed);
    const shortClosedResult = await verifier.verify(shortClosedPlan, createFramekitRenderResult(shortClosedPlan, { path: shortClosed, format: "mp4" }));
    assert.equal(shortClosedResult.status, "passed", "five black frames followed by a bright final frame are shorter than 0.2 seconds");
    const slowSource = join(directory, "five-fps-intended-tail.mp4");
    const slowRendered = join(directory, "five-to-thirty-fps.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=320x180:r=5:d=2", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=gte(n\\,9)", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "1", "-t", "2", slowSource]);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", slowSource, "-vf", "fps=30", "-c:v", "libx264", "-c:a", "copy", slowRendered]);
    const slowPlan = await makePlan(slowSource, slowRendered);
    const slowResult = await verifier.verify(slowPlan, createFramekitRenderResult(slowPlan, { path: slowRendered, format: "mp4" }));
    assert.equal(slowResult.status, "passed", `one intentionally black source frame must cover its 0.2-second interval: ${JSON.stringify(slowResult)}`);
    const splitPlan = async (sourcePath: string, outputPath = blackTail, secondSourcePath?: string) => {
      const base = await makePlan(sourcePath, outputPath);
      const timeline = structuredClone(base.timeline);
      const clip = timeline.sequence.occurrences[0]!;
      if (secondSourcePath) timeline.resources.push(fixtureResource("media-second", secondSourcePath, await digest(secondSourcePath)));
      timeline.sequence.occurrences = [
        { ...clip, id: "first", durationTime: { value: "1", timescale: "1" } },
        { ...clip, id: "second", ...(secondSourcePath ? { mediaId: "media-second" } : {}), startTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" } },
      ];
      const request = createFramekitRenderRequest({ timeline, target: base.target, parameters: renderParameters(outputPath) });
      return createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    };
    const splitBadPlan = await splitPlan(source);
    const splitBad = await verifier.verify(splitBadPlan, createFramekitRenderResult(splitBadPlan, { path: blackTail, format: "mp4" }));
    assert.equal(splitBad.status, "failed", "black tail in a second bright clip must fail");
    const splitIntendedPlan = await splitPlan(blackTail);
    const splitIntended = await verifier.verify(splitIntendedPlan, createFramekitRenderResult(splitIntendedPlan, { path: blackTail, format: "mp4" }));
    assert.equal(splitIntended.status, "passed", "black tail in the selected second source range must remain valid");
    const distinctPlan = await splitPlan(source, blackTail, join(directory, "fixture-blue-880hz.mp4"));
    const distinct = await verifier.verify(distinctPlan, createFramekitRenderResult(distinctPlan, { path: blackTail, format: "mp4" }));
    assert.equal(distinct.status, "failed", "the second clip must be checked against its own source");
    const distinctIntendedPlan = await splitPlan(source, blackTail, blackTail);
    const distinctIntended = await verifier.verify(distinctIntendedPlan, createFramekitRenderResult(distinctIntendedPlan, { path: blackTail, format: "mp4" }));
    assert.equal(distinctIntended.status, "passed", "an intentional black tail from the second source must remain valid");
    const spanning = join(directory, "spanning-black.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=between(t\\,0.5\\,1.5)", "-c:v", "libx264", "-c:a", "copy", spanning]);
    const spanningPlan = await splitPlan(source, spanning);
    const spanningResult = await verifier.verify(spanningPlan, createFramekitRenderResult(spanningPlan, { path: spanning, format: "mp4" }));
    assert.equal(spanningResult.status, "failed", "a black interval spanning two bright clips must fail");
    const intendedSpanningPlan = await splitPlan(spanning, spanning);
    const intendedSpanning = await verifier.verify(intendedSpanningPlan, createFramekitRenderResult(intendedSpanningPlan, { path: spanning, format: "mp4" }));
    assert.equal(intendedSpanning.status, "passed", "black intervals matching both source ranges remain valid");
    const shortPiece = join(directory, "short-boundary-piece.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=between(t\\,0.9\\,1.3)", "-c:v", "libx264", "-c:a", "copy", shortPiece]);
    const shortPiecePlan = await splitPlan(source, shortPiece);
    const shortPieceResult = await verifier.verify(shortPiecePlan, createFramekitRenderResult(shortPiecePlan, { path: shortPiece, format: "mp4" }));
    assert.equal(shortPieceResult.status, "failed", "a comparable bright source piece must fail even when another piece is too short");
    const shortIntendedPlan = await splitPlan(spanning, shortPiece);
    const shortIntendedResult = await verifier.verify(shortIntendedPlan, createFramekitRenderResult(shortIntendedPlan, { path: shortPiece, format: "mp4" }));
    assert.equal(shortIntendedResult.status, "unavailable", "an unresolved short boundary piece must fail closed");
    assert.equal(shortIntendedResult.error?.code, "RENDER_VISUAL_CHECK_UNAVAILABLE");
    const intendedPlan = await makePlan(black, black);
    const intended = await verifier.verify(intendedPlan, createFramekitRenderResult(intendedPlan, { path: black, format: "mp4" }));
    assert.equal(intended.status, "passed");
    const normalPlan = await makePlan(source, source);
    const normal = await verifier.verify(normalPlan, createFramekitRenderResult(normalPlan, { path: source, format: "mp4" }));
    assert.equal(normal.status, "passed");
    const realFfmpeg = process.env.FFMPEG_BIN || (await execFileAsync("which", ["ffmpeg"])).stdout.trim();
    const failingFfmpeg = join(directory, "failing-visual-check.mjs");
    await writeFile(failingFfmpeg, `#!${process.execPath}\n` + [
      'import { spawnSync } from "node:child_process";',
      'const args = process.argv.slice(2);',
      'if (args.some((value) => value.includes("blackdetect"))) process.exit(42);',
      `process.exit(spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: "inherit" }).status ?? 1);`,
    ].join("\n"));
    await chmod(failingFfmpeg, 0o755);
    const unavailable = await new FfmpegRenderVerifier({ ffmpegPath: failingFfmpeg }).verify(normalPlan, createFramekitRenderResult(normalPlan, { path: source, format: "mp4" }));
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.error?.code, "RENDER_VISUAL_CHECK_UNAVAILABLE");
    const mixedSource = join(directory, "black-then-red.mp4");
    const firstSecond = join(directory, "intended-first-second.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", source, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=lt(t\\,1)", "-c:v", "libx264", "-c:a", "copy", mixedSource]);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", mixedSource, "-t", "1", "-c:v", "libx264", "-c:a", "aac", "-ar", "48000", "-ac", "1", firstSecond]);
    const rangePlan = await makePlan(mixedSource, firstSecond, 1);
    const rangeResult = await verifier.verify(rangePlan, createFramekitRenderResult(rangePlan, { path: firstSecond, format: "mp4" }));
    assert.equal(rangeResult.status, "passed", `non-black source outside the selected range must not invalidate intended black: ${JSON.stringify(rangeResult)}`);
    const brightRangePlan = await makePlan(mixedSource, firstSecond, 1, 1);
    const brightRange = await verifier.verify(brightRangePlan, createFramekitRenderResult(brightRangePlan, { path: firstSecond, format: "mp4" }));
    assert.equal(brightRange.status, "failed", "source comparison must use the selected nonzero source offset");
    assert.equal(brightRange.checks.find((check) => check.name === "unexpected-black")?.passed, false);
    const fourSeconds = join(directory, "four-seconds.mp4");
    const manyIntervals = join(directory, "many-black-intervals.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "1", "-t", "4", fourSeconds]);
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-y", "-i", fourSeconds, "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable=lt(mod(t\\,0.4)\\,0.2)", "-c:v", "libx264", "-c:a", "copy", manyIntervals]);
    const manyPlan = await makePlan(fourSeconds, manyIntervals, 4);
    const many = await verifier.verify(manyPlan, createFramekitRenderResult(manyPlan, { path: manyIntervals, format: "mp4" }));
    assert.equal(many.status, "unavailable", `excess black intervals must not bypass the bounded visual check: ${JSON.stringify(many)}`);
    assert.equal(many.error?.code, "RENDER_VISUAL_CHECK_UNAVAILABLE");
    const original = await readFile(source);
    try {
      await appendFile(source, Buffer.from([0]));
      const changed = await verifier.verify(badPlan, createFramekitRenderResult(badPlan, { path: black, format: "mp4" }));
      assert.equal(changed.status, "unavailable");
      assert.equal(changed.error?.code, "RENDER_SOURCE_CHANGED");
    } finally { await writeFile(source, original); }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ffprobe verifier rejects a sparse video despite its nominal frame rate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-sparse-video-"));
  try {
    const outputPath = join(directory, "sparse.mp4");
    await writeFile(outputPath, "fixture output");
    const ffprobePath = join(directory, "ffprobe.mjs");
    const probe = {
      streams: [{ codec_type: "video", codec_name: "h264", width: 320, height: 180, r_frame_rate: "30/1", avg_frame_rate: "1/1" }],
      format: { format_name: "mp4", duration: "2" },
    };
    await writeFile(ffprobePath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(probe))});\n`);
    await chmod(ffprobePath, 0o755);
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: renderParameters(outputPath) });
    const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: "mp4" });
    const verification = await new FfmpegRenderVerifier({ ffprobePath }).verify(plan, result);
    const frameRateCheck = verification.checks.find((check) => check.name === "frame-rate");
    assert.equal(frameRateCheck?.passed, false);
    assert.deepEqual(frameRateCheck?.observed, { value: "1", timescale: "1" });
    assert.equal(verification.status, "failed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a valid 60 fps render satisfies the output-frame duration bound", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-60fps-duration-"));
  try {
    await execFileAsync(process.execPath, ["scripts/generate-headless-render-fixtures.mjs", directory], { cwd: repositoryRoot, env: process.env });
    const timeline = await fixtureTimeline(directory);
    const outputPath = join(directory, "valid.mp4");
    const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: { ...renderParameters(outputPath), frameRate: { value: "60", timescale: "1" } } });
    const outcome = await renderAndVerifyFramekitProject(request, new FfmpegTimelineRenderer(), new FfmpegRenderVerifier());
    assert.equal(outcome.status, "passed", JSON.stringify(outcome.verification));
    const probe = JSON.parse((await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate:format=duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 120);
    assert.equal(probe.streams[0].avg_frame_rate, "60/1");
    assert.ok(Math.abs(Number(probe.format.duration) - 2) <= 1 / 60);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ffprobe verifier rejects a container tail over one requested output frame", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-output-frame-tolerance-"));
  try {
    const outputPath = join(directory, "tail.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=60:d=2",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.04", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", outputPath]);
    const probe = JSON.parse((await execFileAsync(process.env.FFPROBE_BIN || "ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,avg_frame_rate:format=duration", "-of", "json", outputPath])).stdout);
    assert.equal(Number(probe.streams[0].nb_read_frames), 120);
    assert.equal(probe.streams[0].avg_frame_rate, "60/1");
    assert.ok(Number(probe.format.duration) - 2 > 1 / 60 && Number(probe.format.duration) - 2 < 0.05);
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: { ...renderParameters(outputPath), frameRate: { value: "60", timescale: "1" } } });
    const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: "mp4" });
    const verification = await new FfmpegRenderVerifier().verify(plan, result);
    assert.equal(verification.checks.find((check) => check.name === "frame-count")?.passed, true);
    assert.equal(verification.checks.find((check) => check.name === "duration")?.passed, false);
    assert.equal(verification.status, "failed");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("duration tolerance follows the output frame rate and cannot be widened", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-duration-tolerance-"));
  try {
    const outputPath = join(directory, "output.mp4"); await writeFile(outputPath, "fixture output");
    const ffprobePath = join(directory, "ffprobe.mjs");
    const timeline = minimalTimeline();
    const run = async (rate: number, duration: number, configured?: number) => {
      const metadata = { streams: [{ codec_type: "video", codec_name: "h264", width: 320, height: 180,
        r_frame_rate: `${rate}/1`, avg_frame_rate: `${rate}/1`, nb_read_frames: String(rate * 2) }], format: { format_name: "mp4", duration: String(duration) } };
      await writeFile(ffprobePath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(metadata))});\n`); await chmod(ffprobePath, 0o755);
      const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
        parameters: { ...renderParameters(outputPath), frameRate: { value: String(rate), timescale: "1" } } });
      const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
      const result = createFramekitRenderResult(plan, { path: outputPath, format: "mp4" });
      const verification = await new FfmpegRenderVerifier({ ffprobePath, ...(configured === undefined ? {} : { durationToleranceSeconds: configured }) }).verify(plan, result);
      return verification.checks.find((check) => check.name === "duration")?.passed;
    };
    assert.equal(await run(60, 2.016), true);
    assert.equal(await run(60, 2.018), false);
    assert.equal(await run(60, 1.982), false);
    assert.equal(await run(24, 2.041), true);
    assert.equal(await run(24, 2.042), false);
    assert.equal(await run(60, 2.018, 0.1), false);
    assert.equal(await run(60, 2.01, 0.005), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("reverified artifact distinguishes total output silence from unknown music audibility", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-output-silence-"));
  try {
    for (const kind of ["silent", "absent", "non-silent"] as const) {
      const outputPath = join(directory, `${kind}.mp4`);
      const args = ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=2"];
      if (kind !== "absent") args.push("-f", "lavfi", "-i", kind === "silent" ? "anullsrc=r=48000:cl=mono:d=2" : "sine=frequency=440:sample_rate=48000:duration=2");
      args.push("-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p");
      if (kind !== "absent") args.push("-c:a", "aac"); else args.push("-an");
      args.push("-y", outputPath); await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", args);
      const timeline = minimalTimeline();
      if (kind === "absent") timeline.resources[0]!.metadata!.streams = timeline.resources[0]!.metadata!.streams.filter((stream) => stream.kind === "video");
      const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: renderParameters(outputPath) });
      const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
      const render = createFramekitRenderResult(plan, { path: outputPath, format: "mp4" });
      const verifier = new FfmpegRenderVerifier(); const verification = await verifier.verify(plan, render);
      assert.equal(verification.status, "passed", JSON.stringify(verification));
      const observation = await reverifyBriefArtifactObservation({ status: "passed", plan, render, verification }, verifier);
      assert.ok(observation);
      assert.equal(observation.outputAudio, kind === "non-silent" ? undefined : kind);
      if (kind === "silent") {
        const changed = structuredClone(verification);
        changed.checks.find((check) => check.name === "audio-true-peak")!.observed = -20;
        assert.equal(await reverifyBriefArtifactObservation({ status: "passed", plan, render, verification }, { verify: async () => changed }), undefined,
          "conflicting original and current audio evidence must fail closed");
        const ambiguous = structuredClone(verification);
        ambiguous.checks.push(structuredClone(ambiguous.checks.find((check) => check.name === "audio-true-peak")!));
        const uncertain = await reverifyBriefArtifactObservation({ status: "passed", plan, render, verification: ambiguous }, { verify: async () => ambiguous });
        assert.equal(uncertain?.outputAudio, undefined, "duplicate peak checks cannot establish silence");
      }
    }
    const multiPath = join(directory, "multiple-audio.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=2",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", multiPath]);
    const multiTimeline = minimalTimeline();
    const multiRequest = createFramekitRenderRequest({ timeline: multiTimeline, target: { projectId: multiTimeline.project.id, sequenceId: multiTimeline.sequence.id }, parameters: renderParameters(multiPath) });
    const multiPlan = createFramekitRenderPlan(multiRequest, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    const multiRender = createFramekitRenderResult(multiPlan, { path: multiPath, format: "mp4" });
    const multiVerifier = new FfmpegRenderVerifier(); const multiVerification = await multiVerifier.verify(multiPlan, multiRender);
    assert.equal(multiVerification.status, "passed");
    assert.equal(multiVerification.artifact?.streams.filter((stream) => stream.kind === "audio").length, 2);
    const multiObservation = await reverifyBriefArtifactObservation({ status: "passed", plan: multiPlan, render: multiRender, verification: multiVerification }, multiVerifier);
    assert.ok(multiObservation); assert.equal(multiObservation.outputAudio, undefined, "a silent first stream does not establish silence in other streams");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ffprobe verifier requires decoded frame count despite matching rate metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-frame-count-"));
  try {
    const outputPath = join(directory, "output.mp4");
    await writeFile(outputPath, "fixture output");
    const ffprobePath = join(directory, "ffprobe.mjs");
    const probe = {
      streams: [{ codec_type: "video", codec_name: "h264", width: 320, height: 180, r_frame_rate: "30/1", avg_frame_rate: "30/1", nb_read_frames: "2" }],
      format: { format_name: "mp4", duration: "2" },
    };
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id }, parameters: renderParameters(outputPath) });
    const plan = createFramekitRenderPlan(request, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: "mp4" });
    for (const [count, expected] of [["2", false], ["N/A", false], ["59", false], ["60", true], ["61", false]] as const) {
      probe.streams[0]!.nb_read_frames = count;
      await writeFile(ffprobePath, `#!/usr/bin/env node\nif (!process.argv.includes("-count_frames")) process.exit(1);\nprocess.stdout.write(${JSON.stringify(JSON.stringify(probe))});\n`);
      await chmod(ffprobePath, 0o755);
      const verification = await new FfmpegRenderVerifier({ ffprobePath }).verify(plan, result);
      const check = verification.checks.find((item) => item.name === "frame-count");
      assert.equal(check?.passed, expected, count);
      if (!expected) assert.equal(verification.status, "failed");
    }
    const fractionalRequest = createFramekitRenderRequest({ timeline, target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: { ...renderParameters(outputPath), frameRate: { value: "30000", timescale: "1001" } } });
    const fractionalPlan = createFramekitRenderPlan(fractionalRequest, { renderer: { id: "ffmpeg-headless", version: "1" }, features: { "local-media": "supported", "structural-edits": "supported" } });
    const fractionalResult = createFramekitRenderResult(fractionalPlan, { path: outputPath, format: "mp4" });
    for (const [count, expected] of [["58", false], ["59", true], ["60", true], ["61", false]] as const) {
      probe.streams[0]!.nb_read_frames = count;
      await writeFile(ffprobePath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(probe))});\n`);
      const verification = await new FfmpegRenderVerifier({ ffprobePath }).verify(fractionalPlan, fractionalResult);
      assert.equal(verification.checks.find((item) => item.name === "frame-count")?.passed, expected, `fractional count ${count}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("source signal checks exact sample ranges and source identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-source-signal-"));
  try {
    const path = join(directory, "source.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[out]",
      "-map", "[out]", "-c:a", "pcm_s16le", "-y", path]);
    const source = { mediaId: "source", source: path, sourceDigest: createHash("sha256").update(await readFile(path)).digest("hex"), mediaKind: "audio" as const };
    const request = { source, startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sampleRate: 48000, channels: 1 };
    const segment = { source, role: "music" as const, start: 0, duration: 2, windows: [{ start: 0, end: 1 }] };
    const stereo = join(directory, "opposite-polarity.wav");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=48000:duration=1", "-af", "pan=stereo|c0=c0|c1=-1*c0", "-c:a", "pcm_s16le", stereo]);
    const opposed = { ...segment, duration: 1, role:"dialogue" as const,
      source: { ...source, source: stereo, sourceDigest: createHash("sha256").update(await readFile(stereo)).digest("hex") } };
    assert.ok((await readMusicLevels(opposed))!.peak < 0.001);
    assert.ok((await readMusicLevels({ ...opposed, preserveChannels:true }))!.peak > 0.12,
      "speech present in either channel vetoes a pause even if the mono sum cancels");
    const quiet = await readMusicLevels(segment);
    assert.equal(quiet?.rms, 0);
    assert.ok(quiet && quiet.peak > 0.12, "peak covers the full placement, including non-speech");
    const active = await readMusicLevels({ ...segment, start: 1, duration: 1 });
    assert.ok(active && Math.abs(active.rms - 0.125 / Math.SQRT2) < 0.001);
    assert.equal(await readMusicLevels({ ...segment, duration: 3 }), undefined);
    assert.equal(await readMusicLevels({ ...segment, source: { ...source, sourceDigest: "0".repeat(64) } }), undefined);
    assert.equal(await inspectSourceSignal(request), "silent");
    assert.equal(await inspectSourceSignal({ ...request, startTime: { value: "1", timescale: "1" } }), "nonzero");
    assert.equal(await inspectSourceSignal({ ...request, durationTime: { value: "2", timescale: "1" } }), "nonzero");
    assert.equal(await inspectSourceSignal({ ...request, startTime: { value: "1", timescale: "96000" } }), "unavailable");
    assert.equal(await inspectSourceSignal({ ...request, durationTime: { value: "3", timescale: "1" } }), "unavailable");
    assert.equal(await inspectSourceSignal({ ...request, channels: 2 }), "unavailable");
    assert.equal(await inspectSourceSignal({ ...request, durationTime: { value: "300", timescale: "1" } }), "unavailable");
    const wrapper = join(directory, "mutating-ffmpeg.mjs");
    const ffmpeg = (await execFileAsync("which", [process.env.FFMPEG_BIN || "ffmpeg"])).stdout.trim();
    await writeFile(wrapper, `#!${process.execPath}\n` + [
      'import { execFileSync } from "node:child_process";', 'import { appendFileSync } from "node:fs";',
      `const output = execFileSync(${JSON.stringify(ffmpeg)}, process.argv.slice(2), { maxBuffer: 1048576 });`,
      `appendFileSync(${JSON.stringify(path)}, "changed");`, 'process.stdout.write(output);',
    ].join("\n"));
    await chmod(wrapper, 0o755);
    assert.equal(await inspectSourceSignal(request, { ffmpegPath: wrapper }), "unavailable", "source changes during decoding invalidate the result");
    await appendFile(path, "changed");
    assert.equal(await inspectSourceSignal(request), "unavailable", "changed source bytes cannot support a signal claim");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ffprobe verifier requires AAC for FFmpeg headless renders", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-verifier-codec-"));
  try {
    const outputPath = join(directory, "non-aac.mp4");
    await writeFile(outputPath, "fixture output");
    const ffprobePath = join(directory, "ffprobe-non-aac.mjs");
    const probeResult = {
      streams: [
        { codec_type: "video", codec_name: "h264", width: 320, height: 180, r_frame_rate: "30/1" },
        { codec_type: "audio", codec_name: "mp3", sample_rate: "48000", channels: 1 },
      ],
      format: { format_name: "mp4", duration: "2" },
    };
    await writeFile(ffprobePath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(probeResult))});\n`);
    await chmod(ffprobePath, 0o755);
    const timeline = minimalTimeline();
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(outputPath),
    });
    const plan = createFramekitRenderPlan(request, {
      renderer: { id: "ffmpeg-headless", version: "1" },
      features: { "local-media": "supported", "structural-edits": "supported" },
    });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: plan.parameters.format });
    const verification = await new FfmpegRenderVerifier({ ffprobePath }).verify(plan, result);
    const audioCheck = verification.checks.find((check) => check.name === "audio-stream");
    assert.equal(verification.status, "failed");
    assert.equal(audioCheck?.passed, false);
    assert.deepEqual(audioCheck?.expected, { sampleRate: 48_000, channels: 1, codec: "aac" });
    assert.equal((audioCheck?.observed as { codec_name?: string }).codec_name, "mp3");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ffprobe verifier rejects output identity or bytes changing during verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-render-verifier-stability-"));
  try {
    const outputPath = join(directory, "output.mp4");
    await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", outputPath,
    ], { cwd: repositoryRoot, env: process.env });
    const ffprobeWrapper = join(directory, "mutating-ffprobe.mjs");
    await writeFile(ffprobeWrapper, [
      "#!/usr/bin/env node",
      "import { appendFileSync } from \"node:fs\";",
      "import { spawnSync } from \"node:child_process\";",
      "const result = spawnSync(process.env.FFPROBE_REAL_BIN, process.argv.slice(2), { encoding: \"utf8\" });",
      "process.stdout.write(result.stdout ?? \"\");",
      "process.stderr.write(result.stderr ?? \"\");",
      "appendFileSync(process.argv.at(-1), \"changed during verification\");",
      "process.exit(result.status ?? 1);",
    ].join("\n"));
    await chmod(ffprobeWrapper, 0o755);
    const timeline = minimalTimeline();
    timeline.sequence.durationTime = { value: "1", timescale: "1" };
    const request = createFramekitRenderRequest({
      timeline,
      target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
      parameters: renderParameters(outputPath),
    });
    const plan = createFramekitRenderPlan(request, {
      renderer: { id: "fixture-provider", version: "1" },
      features: { "local-media": "supported", "structural-edits": "supported" },
    });
    const result = createFramekitRenderResult(plan, { path: outputPath, format: plan.parameters.format });
    const verification = await new FfmpegRenderVerifier({
      ffprobePath: ffprobeWrapper,
      env: { FFPROBE_REAL_BIN: process.env.FFPROBE_BIN || "ffprobe" },
    }).verify(plan, result);
    assert.equal(verification.status, "failed");
    assert.equal(verification.error?.code, "RENDER_OUTPUT_CHANGED");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("render-and-verify preserves explicit unavailable state", async () => {
  const timeline = minimalTimeline();
  const request = createFramekitRenderRequest({
    timeline,
    target: { projectId: timeline.project.id, sequenceId: timeline.sequence.id },
    parameters: renderParameters("/tmp/render-and-verify-unavailable.mp4"),
  });
  const unavailableProvider = {
    id: "unavailable",
    version: "1",
    capabilities: () => ({ renderer: { id: "unavailable", version: "1" }, features: { "local-media": "supported" as const, "structural-edits": "supported" as const } }),
    async render() { throw new Error("RENDERER_UNAVAILABLE: ffmpeg is not configured"); },
  };
  const outcome = await renderAndVerifyFramekitProject(request, unavailableProvider, { verify: async () => ({ status: "passed", checks: [] }) });
  assert.equal(outcome.status, "unavailable");
  assert.equal(outcome.error?.code, "RENDERER_UNAVAILABLE");
});

async function fixtureTimeline(directory: string): Promise<TimelineIr> {
  const redPath = join(directory, "fixture-red-440hz.mp4");
  const bluePath = join(directory, "fixture-blue-880hz.mp4");
  return {
    ...minimalTimeline(),
    sequence: {
      ...minimalTimeline().sequence,
      durationTime: { value: "2", timescale: "1" },
      occurrences: [
        { ...minimalTimeline().sequence.occurrences[0]!, id: "occurrence-red", name: "Red", durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "1", timescale: "4" }, mediaId: "media-red", gainDb: 6, transform: { scaleX: 0.5, scaleY: 0.5 } },
        { ...minimalTimeline().sequence.occurrences[0]!, id: "occurrence-blue", name: "Blue", startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "1", timescale: "2" }, mediaId: "media-blue", transform: undefined },
      ],
      titles: [{ id: "title-opening", text: "OPEN", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, lane: 1 }],
      transitions: [{ id: "transition-red-blue", kind: "cross-dissolve", beforeOccurrenceId: "occurrence-red", afterOccurrenceId: "occurrence-blue", durationTime: { value: "1", timescale: "4" } }],
    },
    resources: [
      fixtureResource("media-red", redPath, await digest(redPath)),
      fixtureResource("media-blue", bluePath, await digest(bluePath)),
    ],
  };
}

function minimalTimeline(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "project-render-and-verify", name: "Render and verify" },
    sequence: {
      id: "sequence-render-and-verify",
      name: "Master",
      durationTime: { value: "2", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [{ id: "occurrence-source", name: "Source", startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, sourceStartTime: { value: "0", timescale: "1" }, track: 0, role: "video", mediaId: "media-source" }],
      storyElements: [],
      markers: [],
      captions: [],
      titles: [],
      transitions: [],
    },
    resources: [fixtureResource("media-source", "/tmp/source.mp4", "0".repeat(64))],
    revision: { id: "revision-render-and-verify", sequence: 3, timestamp: "2026-10-05T00:00:00.000Z" },
  };
}

function fixtureResource(id: string, source: string, sourceDigest: string, sampleRate = 48_000) {
  return {
    id,
    name: id,
    mediaKind: "video" as const,
    source,
    sourceKind: "local-file" as const,
    sourceDigest,
    metadata: {
      durationTime: { value: "2", timescale: "1" },
      streams: [
        { kind: "video" as const, width: 320, height: 180, frameRate: { value: "30", timescale: "1" } },
        { kind: "audio" as const, sampleRate, channels: 1 },
      ],
    },
  };
}

function renderParameters(outputPath: string): FramekitRenderParameters {
  return { outputPath, format: "mp4", width: 320, height: 180, frameRate: { value: "30", timescale: "1" } };
}

async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function frameDigest(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

async function frameAt(videoPath: string, seconds: number, directory: string, label: string): Promise<Buffer> {
  const framePath = join(directory, `${label}.ppm`);
  await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-i", videoPath, "-ss", String(seconds), "-frames:v", "1", "-f", "image2", framePath], { cwd: repositoryRoot, env: process.env });
  return readFile(framePath);
}

function ppmPixel(contents: Buffer, x: number, y: number): { r: number; g: number; b: number } {
  const headerEnd = contents.indexOf(Buffer.from("\n255\n")) + "\n255\n".length;
  const header = contents.subarray(0, headerEnd).toString("ascii").trim().split(/\s+/);
  const width = Number(header[1]);
  const offset = headerEnd + (y * width + x) * 3;
  return { r: contents[offset]!, g: contents[offset + 1]!, b: contents[offset + 2]! };
}

function countBrightPixels(contents: Buffer, left: number, right: number, top: number, bottom: number): number {
  const headerEnd = contents.indexOf(Buffer.from("\n255\n")) + "\n255\n".length;
  const header = contents.subarray(0, headerEnd).toString("ascii").trim().split(/\s+/);
  const width = Number(header[1]);
  let count = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = headerEnd + (y * width + x) * 3;
      if (contents[offset]! > 180 && contents[offset + 1]! > 180 && contents[offset + 2]! > 180) count += 1;
    }
  }
  return count;
}

async function meanVolume(videoPath: string): Promise<number> {
  const result = await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "info", "-ss", "0.1", "-t", "0.5", "-i", videoPath, "-af", "volumedetect", "-f", "null", "-"], { cwd: repositoryRoot, env: process.env, maxBuffer: 8 * 1024 * 1024 });
  const match = result.stderr.match(/mean_volume:\s*(-?[0-9.]+) dB/);
  assert.ok(match, `volumedetect did not produce mean volume for ${videoPath}`);
  return Number(match[1]);
}

test("overlay exclusion requires a verified still or video stream with no audio track", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-overlay-audio-"));
  try {
    for (const [filename, audio] of [["picture.png", false], ["video.mp4", false], ["silent-audio.mp4", true]] as const) {
      const path = join(directory, filename);
      await execFileAsync(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=32x32:r=30:d=1",
        ...(audio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1"] : []),
        ...(filename.endsWith(".png") ? ["-frames:v", "1"] : ["-c:v", "libx264"]), "-threads", "1", path]);
      const source = { mediaId: "overlay", source: path, sourceDigest: createHash("sha256").update(await readFile(path)).digest("hex") };
      const { signal } = new AbortController();
      assert.equal(await readMusicLevels.verifyVisualOnly?.(source, signal), !audio, filename);
      assert.equal(await readMusicLevels.verifyVisualOnly?.(source, AbortSignal.abort()), false);
      assert.equal(await readMusicLevels.verifyVisualOnly?.({ ...source, sourceDigest: "0".repeat(64) }, signal), false);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
