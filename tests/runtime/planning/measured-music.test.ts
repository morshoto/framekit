import assert from "node:assert/strict";
import { test } from "node:test";
import { recommendMusicGain, type MusicLevelReader } from "../../../packages/runtime/src/planning/measured-music.js";
import type { Clip } from "../../../packages/runtime/src/domain/project.js";

const clip = (id: string, role: "video" | "music", start = 2, duration = 4): Clip => ({
  id, role, name: id, mediaId: role, start, duration, track: role === "video" ? 0 : 1,
  startTime: { value: String(start), timescale: "1" }, durationTime: { value: String(duration), timescale: "1" },
  sourceStart: role === "video" ? 3 : 0,
});
const music = { mediaId: "music", source: "song.wav", sourceDigest: "music-hash", mediaKind: "audio" as const, duration: 10 };
const video = { mediaId: "video", source: "interview.mp4", sourceDigest: "video-hash", mediaKind: "video" as const, duration: 10 };
const request = {
  media: [video, music], clips: [clip("talk", "video")], music, placement: { start: 3, end: 6 },
  overlap: { occurrenceId: "talk", coverage: "complete" as const, ranges: [{ start: 3, end: 4 }, { start: 5, end: 6 }] },
  targetDifferenceDb: 16,
};
const levels = (rms: number, peak = 2 * rms) => ({ rms, peak, channels: 1 as const });
const reader = (bed: number, dialogue = 0.1): MusicLevelReader => async ({ source }) => levels(source.mediaId === "music" ? bed : dialogue);

test("normalizes differently mastered beds against the same trimmed dialogue and never boosts", async () => {
  const loud = await recommendMusicGain(request, async (input) => {
    assert.deepEqual(input.windows, [{ start: 0, end: 1 }, { start: 2, end: 3 }]);
    assert.equal(input.start, input.source.mediaId === "video" ? 4 : 0);
    return reader(0.2)(input);
  });
  assert.equal(loud.status, "measured");
  if (loud.status !== "measured") return;
  assert.equal(loud.recommendedGainDb, -22.1);
  const stereo = await recommendMusicGain(request, async (input) => ({ ...(await reader(0.2)(input))!, channels: 2 }));
  assert.equal(stereo.recommendedGainDb, loud.recommendedGainDb, "the decoder already measures the mono mix layout");
  assert.equal(loud.overlapSeconds, 2);
  assert.equal(loud.dialogueDbfs, -20);
  assert.ok(loud.headroomDb >= 3);
  assert.equal((await recommendMusicGain(request, reader(0.02))).recommendedGainDb, -2.1);
  assert.equal((await recommendMusicGain(request, reader(0.002))).recommendedGainDb, 0);
  assert.equal((await recommendMusicGain({ ...request, clips: [{ ...request.clips[0]!, gainDb: -6 }] }, reader(0.2))).recommendedGainDb, -28.1);
});

test("accounts for existing beds by occurrence and source trim, rejecting an exhausted budget", async () => {
  const existing = { ...clip("prior", "music", 4, 2), sourceStart: 1, gainDb: -24 };
  const result = await recommendMusicGain({ ...request, clips: [...request.clips, existing] }, async (input) => {
    if (input.start === 1) assert.deepEqual(input.windows, [{ start: 1, end: 2 }]);
    return reader(0.1)(input);
  });
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  assert.ok(result.recommendedGainDb < -16);
  assert.equal(result.existingBeds[0]?.occurrenceId, "prior");
  assert.match((await recommendMusicGain({ ...request, clips: [...request.clips, { ...existing, gainDb: 0 }] }, reader(0.1))).reason, /existing/i);
});

test("declines missing, short, quiet, silent and peak-unsafe evidence", async () => {
  for (const [input, read, reason] of [
    [{ ...request, overlap: undefined }, reader(0.1), /VAD/],
    [{ ...request, overlap: { ...request.overlap, ranges: [{ start: 3, end: 3.4 }] } }, reader(0.1), /overlap/],
    [request, reader(0.1, 0.0001), /dialogue/i],
    [request, reader(0), /music/i],
    [request, reader(0.1, 0.4), /peak/i],
    [request, async () => undefined, /decode/i],
  ] as const) {
    const result = await recommendMusicGain(input, read);
    assert.equal(result.status, "unavailable");
    assert.equal(result.recommendedGainDb, undefined);
    assert.match(result.reason, reason);
  }
});

test("uses the whole placement peak and withholds gains below the supported floor", async () => {
  const limited = await recommendMusicGain(request, async ({ source }) => source.mediaId === "video" ? levels(0.1, 0.7) : levels(0.1, 1));
  assert.equal(limited.status, "measured");
  if (limited.status !== "measured") return;
  assert.ok(limited.recommendedGainDb < -40 && limited.headroomDb >= 3);
  const unsafe = await recommendMusicGain(request, async ({ source }) => source.mediaId === "video" ? levels(0.1, 0.7079) : levels(0.1, 1));
  assert.equal(unsafe.status, "unavailable");
});

test("music measurement excludes only verified video-only overlays on the dialogue occurrence", async () => {
  const source = { ...video, mediaId: "overlay", source: "logo.png", sourceDigest: "logo-digest" };
  const overlay = { ...clip("logo", "video"), mediaId: "overlay", track: 2, attachedTo: "talk" };
  const input = { ...request, media: [...request.media, source], clips: [...request.clips, overlay] };
  const verified = Object.assign(reader(0.2), { verifyVisualOnly: async (item: { mediaId: string }) => item.mediaId === source.mediaId });
  const baseline = await recommendMusicGain(request, reader(0.2));
  const otherAnchor = { ...request.clips[0]!, track: 1 };
  assert.equal((await recommendMusicGain({ ...input, clips: [otherAnchor, overlay] }, verified)).status, "unavailable");
  assert.deepEqual(await recommendMusicGain(input, verified), baseline);
  for (const invalid of [
    { attachedTo: undefined }, { attachedTo: "other" }, { role: "audio" as const }, { track: 0 }, { track: 0.5 }, { mediaId: "missing" },
    { gainDb: 0 }, { nativeAudioRole: "dialogue" }, { fadeOut: 1 },
  ]) {
    assert.equal((await recommendMusicGain({ ...input, clips: [...request.clips, { ...overlay, ...invalid }] }, verified)).status, "unavailable");
  }
  assert.equal((await recommendMusicGain(input, reader(0.2))).status, "unavailable");
  assert.equal((await recommendMusicGain(input, Object.assign(reader(0.2), { verifyVisualOnly: async () => false }))).status, "unavailable");
  assert.equal((await recommendMusicGain({ ...input, media: [...input.media, source] }, verified)).status, "unavailable");
});

test("overlay probes share one deadline and cancel stalled verification before decoding", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const overlays = ["a", "b", "c"].map((mediaId) => ({ ...video, mediaId, source: mediaId + ".png" }));
  const input = { ...request, media: [...request.media, ...overlays], clips: [...request.clips,
    ...["a", "a", "b", "c"].map((mediaId, i) => ({ ...clip("layer" + i, "video"), mediaId, track: i + 1, attachedTo: "talk" }))] };
  const calls: string[] = [];
  let cancelled = false;
  const guard = Object.assign(async () => assert.fail("must not decode unverified audio"), {
    verifyVisualOnly: async ({ mediaId }: { mediaId: string }, signal?: AbortSignal) => {
      calls.push(mediaId);
      if (mediaId === "a") {
        t.mock.timers.tick(750);
        return true;
      }
      signal?.addEventListener("abort", () => { cancelled = true; });
      return new Promise<boolean>(() => {});
    },
  });
  const pending = recommendMusicGain(input, guard);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["a", "b"]);
  t.mock.timers.tick(250);
  assert.equal(cancelled, true);
  assert.equal((await pending).status, "unavailable");
  assert.deepEqual(calls, ["a", "b"]);
});
