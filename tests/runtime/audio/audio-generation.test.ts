import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { generateAudioAsset, starterChime } from "../../../packages/runtime/src/audio/generate-asset.js";
import { duckingEnvelope } from "../../../packages/runtime/src/audio/ducking.js";

test("generated speech and starter effect are complete, privately staged and digest bound", async t => {
  const root = await mkdtemp(join(tmpdir(), "framekit-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { kind: "narration" as const, text: "confidential narration", wordsPerMinute: 170 };
  const provider = { identity: { provider: "fixture", version: "1", license: "test" }, synthesize: async () => starterChime() };
  const asset = await generateAudioAsset(root, request, provider);
  assert.ok(!JSON.stringify(asset).includes(request.text));
  assert.equal(asset.outputDigest, createHash("sha256").update(await readFile(asset.sourcePath)).digest("hex"));
  assert.ok("textDigest" in asset);
  assert.equal(asset.textDigest, createHash("sha256").update(request.text).digest("hex"));
  const chime = await generateAudioAsset(root, { kind: "chime" });
  assert.equal(chime.durationSeconds, 0.5);
  assert.deepEqual(await readFile(chime.sourcePath), await readFile(asset.sourcePath));
});

test("failure, invalid samples and cancellation leave no completed assets", async t => {
  const root = await mkdtemp(join(tmpdir(), "framekit-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  for (const synthesize of [async () => { throw new Error("failure"); }, async () => new Int16Array(48000),
    async () => { controller.abort(); return starterChime(); }]) {
    await assert.rejects(generateAudioAsset(root, { kind: "narration", text: "Hello", wordsPerMinute: 160 },
      { identity: { provider: "fixture", version: "1", license: "test" }, synthesize }, controller.signal));
    assert.deepEqual(await readdir(root), []);
  }
});

test("ducking uses occurrence timing and validates a complete attack, hold and release", () => {
  const settings = { narrationId: "voice", attackMs: 200, holdMs: 100, releaseMs: 400, reductionDb: 12 };
  assert.deepEqual(duckingEnvelope(settings, 1, 2, 3, 6), { start: 0.8, down: 1, up: 4.1, end: 4.5, reductionDb: 12 });
  assert.throws(() => duckingEnvelope(settings, 1, 1, 2, 3));
  assert.throws(() => duckingEnvelope({ ...settings, reductionDb: -3 }, 0, 1, 2, 5));
  assert.throws(() => duckingEnvelope(settings, 0, 1, 2, 3));
});
