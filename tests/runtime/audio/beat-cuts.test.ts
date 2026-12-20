import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineIr } from "@framekit/runtime";
import { planBeatCut } from "../../../packages/runtime/src/audio/beat-cuts.js";
import { detectPulse } from "../../../adapters/headless/typescript/src/ffmpeg-rhythm.js";

const t = (value: number, timescale = 30) => ({ value: String(value), timescale: String(timescale) });
const pcm = new Int16Array(64000);
for (let i = 0; i < 8; i++) pcm.fill(25000, i * 8000, i * 8000 + 80);
const rhythm = detectPulse(pcm);
const timeline: TimelineIr = {
  schemaVersion: 1, project: { id: "p", name: "p" },
  revision: { id: "r", sequence: 1, timestamp: new Date().toISOString() },
  sequence: { id: "s", name: "s", frameDuration: t(1), durationTime: t(90), markers: [], storyElements: [], captions: [],
    occurrences: [
      { id: "left", mediaId: "left", name: "left", startTime: t(0), durationTime: t(32), sourceStartTime: t(0), track: 0 },
      { id: "right", mediaId: "right", name: "right", startTime: t(32), durationTime: t(58), sourceStartTime: t(10), track: 0 },
      { id: "bed", mediaId: "bed", name: "bed", startTime: t(3), durationTime: t(85), sourceStartTime: t(15), track: 1, role: "music" },
    ] },
  resources: ["left", "right", "bed"].map(id => ({
    id, name: id, source: id, sourceDigest: id, sourceKind: "local-file", mediaKind: id === "bed" ? "audio" : "video",
    metadata: { durationTime: t(120), streams: [{ kind: id === "bed" ? "audio" : "video" }] },
  })),
};
const request = { musicOccurrenceId: "bed", leftId: "left", rightId: "right", maxShiftFrames: 5, protectedRanges: [] };

test("a measured source beat proposes an exact contiguous roll without changing duration", () => {
  const plan = planBeatCut(timeline, rhythm, request);
  assert.equal(plan.status, "preview");
  if (plan.status !== "preview") return;
  assert.equal(plan.selected.frameIndex, 33);
  assert.equal(plan.selected.beatIndex, 3);
  assert.equal(plan.originalFrame, 32);
  assert.equal(plan.operations.length, 3);
  assert.deepEqual(timeline.sequence.occurrences[0]!.durationTime, t(32));
});

test("beat candidates abstain on insufficient handles, protected actions, speech or weak evidence", () => {
  const shifted = structuredClone(timeline);
  shifted.resources[2]!.sourceRange = { start: t(3), duration: t(120) };
  assert.deepEqual(planBeatCut(shifted, rhythm, request), { status: "skipped", reason: "UNSUPPORTED_RESOURCE_ORIGIN" });
  assert.equal(planBeatCut(timeline, { ...rhythm, confidence: 0.2 }, request).status, "skipped");
  for (const kind of ["speech", "action"] as const) {
    assert.equal(planBeatCut(timeline, rhythm, { ...request, protectedRanges: [{ kind, startFrame: 31, endFrame: 35 }] }).status, "skipped");
  }
  const short = structuredClone(timeline);
  short.resources[0]!.metadata!.durationTime = t(32);
  assert.equal(planBeatCut(short, rhythm, request).status, "skipped");
  const spoken = structuredClone(timeline);
  spoken.resources[1]!.metadata!.streams.push({ kind: "audio" });
  assert.equal(planBeatCut(spoken, rhythm, request).status, "skipped");
});

test("fractional frame snap remains inside the trimmed bed and uses occurrence-specific offsets", () => {
  const fractional = structuredClone(timeline);
  fractional.sequence.frameDuration = t(1001, 30000);
  for (const occurrence of fractional.sequence.occurrences) {
    for (const duration of [occurrence.startTime, occurrence.durationTime]) {
      duration.value = String(Number(duration.value) * 1001);
      duration.timescale = "30000";
    }
  }
  const plan = planBeatCut(fractional, rhythm, request);
  assert.equal(plan.status, "preview");
  if (plan.status !== "preview") return;
  assert.equal(plan.selected.frameIndex, 33);
  assert.deepEqual(plan.selected.error, t(1, 1000));
  fractional.sequence.occurrences[2]!.durationTime = t(1001, 1000);
  assert.equal(planBeatCut(fractional, rhythm, request).status, "skipped");
});
