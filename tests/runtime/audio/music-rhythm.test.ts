import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore, MusicRhythmIndex, type ProjectSnapshot } from "@framekit/runtime";

import assert from "node:assert/strict";
import test from "node:test";
import { detectPulse } from "../../../adapters/headless/typescript/src/ffmpeg-rhythm.js";
import { mapMusicBeats } from "../../../packages/runtime/src/audio/music-rhythm.js";

function clicks(seconds: number[], duration = 8) {
  const samples = new Int16Array(16000 * duration);
  for (const time of seconds) samples.fill(20000, Math.round(time * 16000), Math.round(time * 16000) + 160);
  return detectPulse(samples);
}
const t = (value: number, timescale = 1) => ({ value: String(value), timescale: String(timescale) });

test("measured transients yield rational 120 BPM, never inferred missing beats", () => {
  const times = Array.from({ length: 16 }, (_, i) => i * 0.5).filter(v => v !== 2);
  const rhythm = clicks(times);
  assert.equal(rhythm.tempoBpm, 120);
  assert.deepEqual(rhythm.beats.map(b => b.time), times.map(time => t(time * 16000, 16000)));
  assert.ok(rhythm.confidence > 0.8);
});

test("silence, isolated transients and changing tempo cannot force a constant pulse", () => {
  for (const input of [[], [0.3, 1.21, 1.99, 2.16, 3.03, 4.1, 5.99, 6.7, 7.1],
    [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.39, 4.78, 5.17, 5.56, 5.95, 6.34, 6.73, 7.12, 7.51]]) {
    const rhythm = clicks(input);
    assert.equal(rhythm.beats.length, 0);
    assert.equal(rhythm.tempoBpm, undefined);
    assert.equal(rhythm.onsets.length, input.length);
  }
});

test("trimmed and repeated source beats map per occurrence on a fractional frame grid", () => {
  const rhythm = clicks(Array.from({ length: 16 }, (_, i) => i * 0.5));
  const mapped = mapMusicBeats(rhythm, t(1001, 30000), [2, 4].map((start, i) => ({
    id: String(i), name: "music", start, startTime: t(start), duration: 1, durationTime: t(1),
    sourceStartTime: t(i + 1), track: 1,
  })));
  assert.deepEqual(mapped.map(m => m.beatIndex), [2, 3, 4, 5]);
  assert.deepEqual(mapped.map(m => m.frameIndex), [60, 75, 120, 135]);
  assert.deepEqual(mapped.map(m => m.occurrenceId), ["0", "0", "1", "1"]);
  assert.deepEqual(mapped[0]!.sourceTime, t(16000, 16000));
  assert.deepEqual(mapped[0]!.timelineTime, t(2));
  assert.deepEqual(mapped[0]!.error, t(1, 500));
  assert.deepEqual(mapped[0]!.tolerance, t(1001, 60000));
});

test("cache requires source, provider configuration and intact artifacts; cancelled work never publishes", async ctx => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-rhythm-"));
  ctx.after(() => rm(directory, { recursive: true, force: true }));
  const source = { mediaId: "a", source: join(directory, "source.wav"), duration: 8, mediaKind: "audio" as const,
    sourceDigest: createHash("sha256").update("sample").digest("hex") };
  await writeFile(source.source, "sample");
  const project = { projectId: "test", projectName: "test", media: [source], revision: { id: "r", sequence: 1, timestamp: new Date().toISOString() },
    timeline: { id: "seq", name: "test", duration: 0, clips: [], frameDuration: t(1, 24), markers: [], captions: [], storyElements: [] } } satisfies ProjectSnapshot;
  let calls = 0, configurationDigest = "1";
  const service = new MusicRhythmIndex(new InMemorySemanticMediaIndexStore(), new InMemoryAnalysisArtifactStore(), {
    descriptor: async () => ({ provider: "fixture", id: "pulse", model: "x", version: "1", configurationDigest }),
    analyze: async () => { calls++; return clicks([0, 1, 2, 3, 4, 5, 6, 7]); },
  });
  const run = (signal?: AbortSignal) => service.analyze(project, source, async () => {}, signal);
  await assert.rejects(run(AbortSignal.abort()), /abort/i);
  assert.equal((await service.index.list()).length, 0);
  const hit = async () => { const result = await run(); assert.ok("cacheHit" in result); return result.cacheHit; };
  const first = await run();
  assert.equal(first.status, "AVAILABLE");
  assert.equal(await hit(), true);
  assert.equal(calls, 1);
  configurationDigest = "2";
  assert.equal(await hit(), false);
  assert.equal(calls, 2);
  const corrupt = (await service.index.load(source))!;
  corrupt.rhythm!.beats = [];
  await service.index.save(corrupt);
  assert.equal(await hit(), false);
  assert.equal(calls, 3);
  await writeFile(source.source, "changed");
  await assert.rejects(run(), /MEDIA_CHANGED/);
});

test("occurrence frame mapping honors a nonzero sequence grid and requires rational source offsets", () => {
  const pulse = clicks([0, 1, 2, 3, 4, 5, 6, 7]);
  const clip = { id: "bed", startTime: t(0), durationTime: t(8) };
  const mapped = mapMusicBeats(pulse, t(1, 24), [clip], t(1, 48));
  const one = mapped.find(m => m.beatIndex === 1)!;
  assert.deepEqual(one.frameTime, t(49, 48));
  assert.deepEqual(one.error, t(1, 48));
  assert.deepEqual(mapMusicBeats(pulse, t(1, 24))[1]!.frameTime, t(1));
  assert.throws(() => mapMusicBeats(pulse, t(1, 24), [{ ...clip, sourceStart: 1 }]), /rational source start/);
});
