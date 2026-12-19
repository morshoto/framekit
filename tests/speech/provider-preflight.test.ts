import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AudioAnalyzer, SpeechAnalyzer } from "@framekit/runtime";
import { runAnalysisProviderPreflight } from "../../scripts/run-analysis-provider-preflight.js";

const spec = JSON.parse(await readFile(new URL("../fixtures/codex-video-speech/fixture-spec.json", import.meta.url), "utf8")) as {
  clips: Array<{ id: string; filename: string; expectedTokens: string[] }>;
};

async function fixtures(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "framekit-provider-preflight-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const assets = [];
  for (const clip of spec.clips) {
    const data = Buffer.from("synthetic fixture " + clip.id);
    await writeFile(join(directory, clip.filename), data);
    assets.push({ filename: clip.filename, sha256: createHash("sha256").update(data).digest("hex") });
  }
  await writeFile(join(directory, "fixture-manifest.json"), JSON.stringify({ assets }));
  return directory;
}

function speech(vad = false): SpeechAnalyzer {
  return {
    descriptor: { id: "fixture.preflight", provider: "fixture", version: "1" },
    analyze: async ({ media }, range) => {
      const clip = spec.clips.find((value) => media.mediaId === "preflight-" + value.id)!;
      return {
        observedRange: range, coverageProvenance: "provider",
        words: clip.expectedTokens.map((text, index) => ({ text, start: range!.start + index, end: range!.start + index + 0.5, confidence: 1 })),
        sourceTimebase: { value: "1", timescale: "1000" },
        ...(vad ? { vadSegments: [{ start: range!.start, end: range!.end, kind: "speech" as const }] } : {}),
      };
    },
  };
}

const audio: AudioAnalyzer = {
  descriptor: { id: "fixture.audio", provider: "fixture", version: "1" },
  analyze: async (_input, range) => ({ integratedLufs: -18, truePeakDb: -1, silenceMs: 0, signalScope: "source",
    sourceTimebase: { value: "1", timescale: "48000" }, signalFormat: { sampleRate: 48000, channels: 1 },
    measuredRange: range }),
};

test("provider preflight preserves transcription while required VAD and audio stay blocked", async (t) => {
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: speech() });
  assert.equal(report.status, "blocked");
  assert.equal(report.nativeAcceptance, "not-run");
  assert.equal(report.evidence, "headless-command-provider");
  assert.equal(report.sourceIntegrity, "unchanged");
  for (const asset of report.assets) {
    assert.equal(asset.speech.status, "available");
    assert.equal(asset.speech.expectedTokensMatched, true);
    assert.equal(asset.vad.status, "unavailable");
    assert.equal(asset.audio.status, "unavailable");
    assert.equal(asset.audio.integratedLufs, undefined);
  }
});

test("ready provider preflight does not claim native acceptance", async (t) => {
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: speech(true), audioAnalyzer: audio });
  assert.equal(report.status, "ready");
  assert.equal(report.nativeAcceptance, "not-run");
  for (const asset of report.assets) {
    assert.equal(asset.vad.status, "available");
    assert.equal(asset.vad.activityPresent, true);
    assert.deepEqual(asset.vad.segments, [{ ...asset.requestedRange, kind: "speech" }]);
    assert.equal(asset.audio.signalScope, "source");
    assert.deepEqual(asset.audio.sourceTimebase, { value: "1", timescale: "48000" });
    assert.deepEqual(asset.audio.signalFormat, { sampleRate: 48000, channels: 1 });
    assert.deepEqual(asset.audio.measuredRange, asset.requestedRange);
  }
});

test("provider preflight retains a detector failure separately from transcription", async t => {
  const original = speech();
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: {
    ...original, analyze: async (input, range) => ({ ...await original.analyze(input, range), vadUnavailableReason: "SILERO_VAD_MODEL_MISMATCH" }),
  } });
  for (const asset of report.assets) {
    assert.equal(asset.speech.status, "available");
    assert.equal(asset.vad.status, "unavailable");
    assert.equal(asset.vad.reason, "SILERO_VAD_MODEL_MISMATCH");
  }
});

test("provider preflight distinguishes empty activity from unavailable detection", async t => {
  const original = speech();
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: {
    ...original, analyze: async (input, range) => ({ ...await original.analyze(input, range), vadSegments: [] }),
  }, audioAnalyzer: audio });
  assert.equal(report.status, "blocked");
  for (const asset of report.assets) {
    assert.equal(asset.vad.status, "available");
    assert.equal(asset.vad.activityPresent, false);
    assert.equal(asset.vad.segmentCount, 0);
  }
});

test("provider preflight preserves a safe audio rejection code without unfiltered details", async t => {
  for (const [reason, expected] of [["AUDIO_SILENT", "AUDIO_SILENT"], ["private diagnostic /secret", "provider-rejected-audio"]]) {
    const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), audioAnalyzer: {
      ...audio, analyze: async (_input, range) => ({ integratedLufs: -18, truePeakDb: -1, silenceMs: 0,
        measuredRange: range, valid: false, invalidReason: reason }),
    } });
    assert.equal(report.status, "blocked");
    for (const asset of report.assets) assert.equal(asset.audio.reason, expected);
  }
});

for (const missing of ["model", "hash"] as const) test(`provider preflight CLI rejects VAD configuration missing ${missing}`, async t => {
  const directory = await fixtures(t);
  let diagnostic = "";
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/run-analysis-provider-preflight.ts", "--fixtures", directory, "--output", join(directory, "report.json")], {
      env: { ...process.env, FRAMEKIT_SPEECH_ANALYZER: "", FRAMEKIT_AUDIO_ANALYZER: "",
        FRAMEKIT_SPEECH_MODEL_ASSET_PATH: undefined, FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: undefined,
        FRAMEKIT_SILERO_VAD_MODEL: missing === "model" ? undefined : join(directory, "model"),
        FRAMEKIT_SILERO_VAD_SHA256: missing === "hash" ? undefined : "a".repeat(64) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", chunk => { diagnostic += String(chunk); });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 1);
  assert.match(diagnostic, /ANALYZER_SETUP_REQUIRED/);
});

test("provider preflight CLI honors required VAD provenance", async t => {
  const directory = await fixtures(t);
  const command = join(directory, "incomplete-provider.mjs"), output = join(directory, "report.json");
  await writeFile(command, '#!/usr/bin/env node\nlet s="";for await(const c of process.stdin)s+=c;const r=JSON.parse(s);process.stdout.write(JSON.stringify({words:[{text:"hello",start:r.range.start,end:r.range.start+1,confidence:1}],vadSegments:[{start:r.range.start,end:r.range.start+1,kind:"speech"}]}));\n');
  await chmod(command, 0o755);
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/run-analysis-provider-preflight.ts", "--fixtures", directory, "--output", output], {
      env: { ...process.env, FRAMEKIT_SPEECH_ANALYZER: command, FRAMEKIT_SPEECH_ANALYZER_VERSION: "fixture@1", FRAMEKIT_SPEECH_REQUIRE_VAD: "1", FRAMEKIT_AUDIO_ANALYZER: "" },
      stdio: "ignore",
    });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 2);
  const report = JSON.parse(await readFile(output, "utf8"));
  for (const asset of report.assets) {
    assert.equal(asset.speech.status, "unavailable");
    assert.equal(asset.speech.reason, "ANALYZER_INVALID_OUTPUT");
  }
});

for (const kind of ["speech", "vad"] as const) test(`provider preflight CLI rejects a changed configured ${kind} model asset`, async t => {
  const directory = await fixtures(t);
  const command = join(directory, "provider.mjs"), model = join(directory, "model.bin"), output = join(directory, "report.json");
  await writeFile(command, '#!/usr/bin/env node\nlet s="";for await(const c of process.stdin)s+=c;const r=JSON.parse(s);process.stdout.write(JSON.stringify({words:[{text:"alpha",start:r.range.start,end:r.range.start+1,confidence:1}]}));\n');
  await chmod(command, 0o755);
  await writeFile(model, "changed model bytes");
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/run-analysis-provider-preflight.ts", "--fixtures", directory, "--output", output], {
      env: { ...process.env, FRAMEKIT_SPEECH_ANALYZER: command, FRAMEKIT_SPEECH_ANALYZER_VERSION: "fixture@1", FRAMEKIT_SPEECH_REQUIRE_VAD: "0",
        FRAMEKIT_SPEECH_MODEL_ASSET_PATH: kind === "speech" ? model : undefined,
        FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: kind === "speech" ? "a".repeat(64) : undefined,
        FRAMEKIT_SILERO_VAD_MODEL: kind === "vad" ? model : "", FRAMEKIT_SILERO_VAD_SHA256: kind === "vad" ? "a".repeat(64) : "",
        FRAMEKIT_AUDIO_ANALYZER: "" },
      stdio: "ignore",
    });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 2);
  const report = JSON.parse(await readFile(output, "utf8"));
  for (const asset of report.assets) {
    assert.equal(asset.speech.status, "unavailable");
    assert.equal(asset.speech.reason, "ANALYZER_MODEL_CHANGED");
  }
});

test("provider preflight CLI records the configured speech model identity", async t => {
  const directory = await fixtures(t);
  const command = join(directory, "provider.mjs"), output = join(directory, "report.json");
  await writeFile(command, '#!/usr/bin/env node\nlet s="";for await(const c of process.stdin)s+=c;const r=JSON.parse(s);process.stdout.write(JSON.stringify({words:[{text:"alpha",start:r.range.start,end:r.range.start+1,confidence:1}]}));\n');
  await chmod(command, 0o755);
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/run-analysis-provider-preflight.ts", "--fixtures", directory, "--output", output], {
      env: { ...process.env, FRAMEKIT_SPEECH_ANALYZER: command, FRAMEKIT_SPEECH_ANALYZER_VERSION: "fixture@1", FRAMEKIT_SPEECH_REQUIRE_VAD: "0",
        FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: "fixture-model@revision", FRAMEKIT_SPEECH_MODEL_ASSET_PATH: undefined,
        FRAMEKIT_SPEECH_MODEL_ASSET_SHA256: undefined, FRAMEKIT_SILERO_VAD_MODEL: "", FRAMEKIT_SILERO_VAD_SHA256: "", FRAMEKIT_AUDIO_ANALYZER: "" },
      stdio: "ignore",
    });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 2);
  const report = JSON.parse(await readFile(output, "utf8"));
  for (const asset of report.assets) assert.equal(asset.speech.provider.model, "fixture-model@revision");
});

test("provider preflight CLI records its own repository head from another checkout", async t => {
  const directory = await fixtures(t);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  execFileSync("git", ["init", "-q", directory], { env: cleanEnv });
  execFileSync("git", ["-C", directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"], { env: cleanEnv });
  const foreignHead = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8", env: cleanEnv }).trim();
  const script = fileURLToPath(new URL("../../scripts/run-analysis-provider-preflight.ts", import.meta.url));
  const expectedHead = execFileSync("git", ["-C", fileURLToPath(new URL("../../", import.meta.url)), "rev-parse", "HEAD"], { encoding: "utf8", env: cleanEnv }).trim();
  assert.notEqual(foreignHead, expectedHead);
  const output = join(directory, "report.json");
  let diagnostic = "";
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script, "--fixtures", directory, "--output", output], {
      cwd: directory, env: { ...cleanEnv, GIT_DIR: join(directory, ".git"), GIT_WORK_TREE: directory, TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)), FRAMEKIT_SPEECH_ANALYZER: "", FRAMEKIT_AUDIO_ANALYZER: "" }, stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", chunk => { diagnostic += String(chunk); });
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 2, diagnostic);
  assert.equal(JSON.parse(await readFile(output, "utf8")).executedHead, expectedHead);
});

test("provider preflight verifies fixture hashes before invoking analyzers", async (t) => {
  const directory = await fixtures(t);
  await writeFile(join(directory, spec.clips[0]!.filename), "replaced");
  let calls = 0;
  await assert.rejects(runAnalysisProviderPreflight({ fixtures: directory, speechAnalyzer: {
    ...speech(), analyze: async () => { calls++; throw new Error("must not run"); },
  } }), /PREFLIGHT_SOURCE_CHANGED/);
  assert.equal(calls, 0);
});

test("provider preflight requires version pins before invoking a provider", async (t) => {
  let calls = 0;
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: {
    descriptor: { id: "fixture.preflight", provider: "fixture" },
    analyze: async () => { calls++; throw new Error("must not run"); },
  } });
  assert.equal(calls, 0);
  assert.equal(report.status, "blocked");
  for (const asset of report.assets) assert.equal(asset.speech.reason, "provider-version-unpinned");
});

test("provider preflight reports an independent expected-token mismatch", async (t) => {
  const report = await runAnalysisProviderPreflight({ fixtures: await fixtures(t), speechAnalyzer: {
    ...speech(true), analyze: async (_input, range) => ({
      words: [{ text: "unrelated", start: range!.start, end: range!.start + 1, confidence: 1 }],
      sourceTimebase: { value: "1", timescale: "1000" },
      vadSegments: [{ start: range!.start, end: range!.end, kind: "speech" }],
    }),
  }, audioAnalyzer: audio });
  assert.equal(report.status, "blocked");
  for (const asset of report.assets) {
    assert.equal(asset.speech.status, "available");
    assert.equal(asset.speech.expectedTokensMatched, false);
  }
});

test("provider readiness requires observed coverage and audio provenance for each source range", async t => {
  const directory = await fixtures(t);
  const complete = speech(true);
  for (const [offset, expected] of [[0.2, "ready"], [0.5, "blocked"], [1, "blocked"]] as const) {
    const report = await runAnalysisProviderPreflight({
      fixtures: directory, audioAnalyzer: audio,
      speechAnalyzer: { ...complete, analyze: async (input, range) => ({
        ...await complete.analyze(input, range),
        vadSegments: [{ start: range!.start + offset, end: range!.end, kind: "speech" as const }],
      }) },
    });
    assert.equal(report.assets[0]!.vad.activityPresent, true);
    assert.equal(report.status, expected);
  }
  for (const [firstEnd, expected] of [[8.6, "ready"], [8.59999, "blocked"]] as const) {
    const report = await runAnalysisProviderPreflight({
      fixtures: directory, audioAnalyzer: audio,
      speechAnalyzer: { ...complete, analyze: async (input, range) => {
        const value = await complete.analyze(input, range);
        return input.media.mediaId !== "preflight-B" ? value : { ...value, vadSegments: [
          { start: 5, end: firstEnd, kind: "speech" as const }, { start: 9.4, end: 13, kind: "speech" as const },
        ] };
      } },
    });
    assert.equal(report.status, expected);
  }
  const sparse = await runAnalysisProviderPreflight({
    fixtures: directory, audioAnalyzer: audio,
    speechAnalyzer: { ...complete, analyze: async (input, range) => ({
      ...await complete.analyze(input, range),
      vadSegments: [
        { start: range!.start, end: range!.start + 1, kind: "speech" as const },
        { start: range!.end - 1, end: range!.end, kind: "speech" as const },
      ],
    }) },
  });
  assert.equal(sparse.status, "blocked");
  for (const fault of ["speech-clock", "speech-clock-rebound", "speech-inferred", "speech-partial", "audio-inferred", "audio-partial", "clock", "format", "wrong-rate", "wrong-channels"] as const) {
    const report = await runAnalysisProviderPreflight({
      fixtures: directory,
      speechAnalyzer: { ...complete, analyze: async (input, range) => {
        const result = await complete.analyze(input, range);
        if (input.media.mediaId !== "preflight-B") return result;
        if (fault === "speech-clock-rebound") return { ...result, sourceTimebaseProvenance: "inferred" };
        if (fault === "speech-clock") return { ...result, sourceTimebase: undefined };
        if (fault === "speech-inferred") return { ...result, coverageProvenance: "inferred" };
        if (fault !== "speech-partial") return result;
        const observedRange = { start: range!.start, end: range!.end - 1 };
        return { ...result, observedRange, vadSegments: [{ ...observedRange, kind: "speech" }] };
      } },
      audioAnalyzer: { ...audio, analyze: async (input, range) => {
        const result = await audio.analyze(input, range);
        if (input.media.mediaId !== "preflight-B") return result;
        if (fault === "audio-partial") return { ...result, measuredRange: { start: range!.start + 1, end: range!.end } };
        if (fault === "audio-inferred") return { ...result, measuredRange: undefined };
        if (fault === "clock") return { ...result, sourceTimebase: undefined };
        if (fault === "format") return { ...result, signalFormat: undefined };
        if (fault === "wrong-rate") return { ...result, signalFormat: { channels: 1, sampleRate: 44100 } };
        if (fault === "wrong-channels") return { ...result, signalFormat: { channels: 2, sampleRate: 48000 } };
        return result;
      } },
    });
    assert.equal(report.status, "blocked", fault);
    assert.equal(report.nativeAcceptance, "not-run");
    assert.equal(report.assets[1]!.speech.expectedTokensMatched, true);
    assert.equal(report.assets[1]!.vad.activityPresent, true);
    assert.equal(report.assets[1]!.audio.status, "available");
    assert.equal(report.assets[1]!.speech.sourceTimebaseProvenance, fault.startsWith("speech-clock") ? "inferred" : "provider");
    assert.equal(report.assets[1]!.speech.coverageVerified, !fault.startsWith("speech"), fault);
    assert.equal(report.assets[1]!.audio.coverageVerified, fault.startsWith("speech"), fault);
    assert.equal(report.assets[2]!.audio.coverageVerified, true);
  }
});

test("provider preflight rejects duplicate manifest entries before dispatch", async t => {
  const directory = await fixtures(t);
  const path = join(directory, "fixture-manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.assets.push({ ...manifest.assets[0], sha256: "a".repeat(64) });
  await writeFile(path, JSON.stringify(manifest));
  let calls = 0;
  await assert.rejects(runAnalysisProviderPreflight({ fixtures: directory, speechAnalyzer: {
    ...speech(true), analyze: async () => { calls++; throw new Error("must not run"); },
  } }), /PREFLIGHT_SOURCE_CHANGED/);
  assert.equal(calls, 0);
});
