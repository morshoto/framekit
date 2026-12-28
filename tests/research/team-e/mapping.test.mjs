import assert from "node:assert/strict";
import test from "node:test";
import { validateTimelineIr } from "@framekit/runtime";
import { truth } from "../team-b/accuracy.mjs";
import { observation, toIr, fromIr, frame } from "./mapping.mjs";

for (const id of ["micro", "silent-680", "connected"]) {
  test(id + " preserves repeated sources, roles, ranges and parent offsets", () => {
    const source = observation(id);
    const mapped = toIr(source);
    validateTimelineIr(mapped.timeline);
    const seq = mapped.timeline.sequence;
    const expected = truth(id === "connected" ? "micro" : id);
    assert.equal(frame(seq.durationTime), expected.duration);
    assert.deepEqual(seq.occurrences.filter(c => !c.track).map(c => ({
      project: mapped.timeline.project.id, occurrenceId: c.id,
      sourceDigest: mapped.timeline.resources.find(r => r.id === c.mediaId).sourceDigest,
      source: [frame(c.sourceStartTime), frame(c.sourceStartTime) + frame(c.durationTime)],
      timeline: [frame(c.startTime), frame(c.startTime) + frame(c.durationTime)],
    })), expected.rows);
    assert.deepEqual(fromIr(mapped), source);
    for (const field of ["sourceIdentity", "occurrences", "time", "roles", "connections", "offsets"]) {
      assert.equal(mapped.coverage[field], "exact");
    }
    assert.equal(mapped.coverage.opaque, "unsupported");
    if (id === "connected") {
      const music = seq.occurrences.at(-1);
      assert.equal(music.role, "music");
      assert.equal(music.attachedTo, "o2");
      assert.equal(frame(music.startTime), 28);
      music.startTime = { value: "5", timescale: "4" };
      assert.equal(fromIr(mapped).clips.at(-1).offset, 6);
    }
  });
}

test("equivalent rational times are exact and subframes are never rounded", () => {
  assert.equal(frame({ value: "500", timescale: "1000" }), 12);
  for (const value of ["1", "99999999999999999999999"]) {
    assert.throws(() => frame({ value, timescale: "25" }));
  }
  const mapped = toIr(observation("micro"));
  mapped.timeline.sequence.frameDuration = { value: "1", timescale: "30" };
  assert.throws(() => fromIr(mapped));
});

for (const [field, status, change] of [
  ["roles", "unsupported", x => delete x.clips[0].role],
  ["roles", "lossy", x => x.clips[0].role = "custom-video"],
  ["sourceIdentity", "ambiguous", x => delete x.resources[0].digest],
  ["occurrences", "ambiguous", x => x.clips[1].id = "o1"],
  ["connections", "ambiguous", x => delete x.clips.at(-1).parent],
  ["time", "unsupported", x => x.clips[0].length = 0.5],
  ["offsets", "unsupported", x => delete x.clips[1].offset],
]) test(field + " " + status + " preserves raw evidence", () => {
  const source = observation("connected");
  change(source);
  const result = toIr(source);
  assert.equal(result.coverage[field], status);
  assert.equal(result.timeline, null);
  assert.deepEqual(result.unmapped, source);
});

test("unknown extensions are preserved without filling partial storage evidence", () => {
  const source = observation("micro");
  source.clips[0].extra = { nested: [4, null] };
  assert.deepEqual(fromIr(toIr(source)), source);
  const partial = { canonical: false, trust: "structural", unknowns: ["timeline.editorFreshness"] };
  const mapped = toIr(partial);
  assert.equal(mapped.timeline, null);
  assert.deepEqual(mapped.unmapped, partial);
});

for (const [name, change] of [
  ["unsupported gain", t => t.sequence.occurrences[0].gainDb = -3],
  ["lost attachment", t => delete t.sequence.occurrences.at(-1).attachedTo],
  ["added caption", t => t.sequence.captions.push({ id: "x", text: "x",
    startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" } })],
  ["renamed project", t => t.project.name = "other"],
]) test("reverse mapping rejects " + name, () => {
  const mapped = toIr(observation("connected"));
  change(mapped.timeline);
  assert.throws(() => fromIr(mapped));
});

test("missing marker times and sparse observations remain unsupported", () => {
  for (const change of [s => s.markers.push({ id: "m", name: "m" }), s => delete s.clips[0]]) {
    const source = observation("micro");
    change(source);
    assert.equal(toIr(source).timeline, null);
  }
});

test("unrepresentable frame boundaries and invalid origins stay unknown", () => {
  for (const change of [
    s => s.clips[0].inFrame = Number.MAX_SAFE_INTEGER,
    s => s.clips[1].offset = 49,
    s => s.clips.at(-1).offset = 25,
    s => s.markers.push({ id: "m", name: "past", frame: 49, length: 1 }),
  ]) {
    const source = observation("connected");
    change(source);
    assert.equal(toIr(source).timeline, null);
  }
});
