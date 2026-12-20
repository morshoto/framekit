import assert from "node:assert/strict";
import test from "node:test";
import { rankMusic } from "../../../packages/runtime/src/audio/music-search.js";

const observed = {
  classes: ["Speech", "Music", "Piano", "Acoustic guitar", "Electronic music", "Orchestra", "Ambient music"],
  embedding: [0, 0.91, 0.26, 0.003, 0.004, 0.001, 0.105],
  speechPeak: 0,
};

test("semantic scores come from measured label-space features and expose unsupported terms", () => {
  const piano = rankMusic("minimal relaxing piano", observed);
  const guitar = rankMusic("calm acoustic background", observed);
  assert.ok(piano.score > guitar.score);
  assert.ok(piano.contributions.some(x => x.label === "Piano"));
  assert.ok(piano.unmatched.includes("minimal"));
  assert.equal(rankMusic("unknowable", observed).status, "UNSUPPORTED_QUERY");
  assert.equal(rankMusic("electronic", observed).status, "LOW_CONFIDENCE");
});

test("partially supported music queries cannot promote a match or hide possible dialogue", () => {
  const supported = rankMusic("quiet", observed);
  const partial = rankMusic("quiet moonlit", observed);
  assert.equal(supported.status, "CANDIDATE");
  assert.equal(partial.status, "LOW_CONFIDENCE");
  assert.deepEqual(partial.unmatched, ["moonlit"]);
  assert.equal(partial.score, supported.score);
  assert.equal(rankMusic("quiet moonlit", { ...observed, speechPeak: 0.4 }).status, "POSSIBLE_DIALOGUE");
  assert.equal(rankMusic("moonlit", observed).status, "UNSUPPORTED_QUERY");
});

test("mixed speech and weak musical evidence are not promoted to clean music", () => {
  assert.equal(rankMusic("piano", { ...observed, speechPeak: 0.95 }).status, "POSSIBLE_DIALOGUE");
  assert.equal(rankMusic("piano", { ...observed, embedding: [0, 0, 0.5, 0, 0, 0, 0] }).status, "LOW_CONFIDENCE");
});

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryAnalysisArtifactStore, InMemorySemanticMediaIndexStore, MusicLibrary } from "@framekit/runtime";

test("music search verifies offline index bytes, provider, source and requested coverage", async ctx => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-search-"));
  ctx.after(() => rm(directory, { recursive: true, force: true }));
  const source = { mediaId: "source", mediaKind: "audio" as const, source: join(directory, "guitar.wav"),
    sourceDigest: createHash("sha256").update("pcm").digest("hex"), duration: 8 };
  await writeFile(source.source, "pcm");
  const revision = { id: "r", sequence: 1, timestamp: new Date().toISOString() };
  const index = new InMemorySemanticMediaIndexStore();
  let calls = 0, model = "a";
  const library = new MusicLibrary(index, new InMemoryAnalysisArtifactStore(), {
    descriptor: async () => ({ id: "fixture", model, configurationDigest: "1", provider: "test", version: "1" }),
    analyze: async (_, requestedRange) => {
      calls++;
      return { ...observed, requestedRange, coverage: requestedRange, sourceTimebase: { value: "1", timescale: "16000" },
        sampling: "fixture", resources: { windows: 2, elapsedMs: 1 } };
    },
  });
  const search = (start = 0) => library.search("piano", [{ source, range: { start, end: 8 } }], revision, async () => {});
  assert.equal((await search()).status, "AVAILABLE");
  assert.equal((await search()).candidates[0]?.cacheHit, true);
  assert.equal(calls, 1);
  await search(1);
  assert.equal(calls, 2);
  model = "b";
  await search(1);
  assert.equal(calls, 3);
  const record = (await index.load(source))!;
  record.musicSemantics!.embedding[2] = 0.01;
  await index.save(record);
  assert.equal((await search(1)).candidates[0]?.status, "CANDIDATE");
  assert.equal(calls, 4);
  assert.equal((await search(8)).status, "UNAVAILABLE");
  await writeFile(source.source, "changed");
  await assert.rejects(search(1), /MEDIA_CHANGED/);
});
