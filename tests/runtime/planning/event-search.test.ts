import assert from "node:assert/strict";
import { test } from "node:test";
import { searchVisualEvents } from "../../../packages/runtime/src/planning/event-search.js";

function clip(id: string, label: string, digest = id, confidence = 0.9) {
  const revision = { id: "r", sequence: 1, timestamp: "2026-01-01T00:00:00Z" };
  const range = { start: 0, end: 6 };
  return {
    ref: { kind: "visual" as const, schemaVersion: 1 as const, revision, analysisRevision: revision,
      source: { mediaId: id, source: "grinding-coffee-beans.mov", duration: 6, sourceDigest: digest },
      provider: { id: "visual", provider: "fixture", model: "m", version: "1", configurationDigest: "config" },
      range, artifactDigest: "artifact-" + id },
    visual: { sampling: { intervalSeconds: 0.5, observedRange: range, framesSampled: 12, maxFrames: 12, truncated: false, sceneChanges: true },
      sourceTimebase: { value: "1", timescale: "24" }, subjects: [], keyframes: [],
      scenes: [{ id: "one", start: 0, end: 6, label, confidence }] },
  };
}

test("event retrieval ranks observations, collapses identical bytes and remains order invariant", () => {
  const inputs = [clip("z", "Grinding coffee beans", "a"), clip("b", "coffee beans in a jar"),
    clip("c", "a hand grinds roasted coffee beans", "c", 0.75), clip("a", "Grinding coffee beans")];
  const search = () => searchVisualEvents(inputs, ["grinding coffee beans", "pouring water"], 3);
  const result = search();
  assert.deepEqual(result[0]!.results.map(row => row.mediaId), ["a", "c"]);
  assert.equal(result[0]!.results[0]!.ref.artifactDigest, "artifact-a");
  assert.equal(result[1]!.status, "no-match");
  inputs.reverse();
  assert.deepEqual(search(), result);
});

test("partial, silent, weak, negated and missing descriptions cannot establish an absent event", () => {
  for (const input of [clip("a", ""), clip("a", "a cup", "a", 0.1), clip("a", "no pouring water")]) {
    assert.equal(searchVisualEvents([input], ["pouring water"], 1)[0]!.status, "insufficient-evidence");
  }
  const item = clip("b", "other action");
  item.visual.sampling.truncated = true;
  assert.equal(searchVisualEvents([item], ["jump"], 1)[0]!.status, "insufficient-evidence");
  assert.equal(searchVisualEvents([], ["jump"], 1)[0]!.status, "insufficient-evidence");
});

test("evidence must coincide in time and bounded queries are cancellable", () => {
  const input = clip("x", "pouring milk");
  input.visual.scenes[0]!.end = 3;
  input.visual.scenes.push({ id: "two", start: 3, end: 6, label: "water bottle", confidence: 0.95 });
  assert.equal(searchVisualEvents([input], ["pouring water"], 2)[0]!.results.length, 0);
  assert.throws(() => searchVisualEvents([input], ["  "], 1));
  assert.throws(() => searchVisualEvents([input], ["water"], 100));
  assert.throws(() => searchVisualEvents([input], ["water"], 1, AbortSignal.abort()), /abort/i);
});

test("retrieval distinguishes semantic ambiguity and co-occurring subjects from distant props", () => {
  const item = { ...clip("s", "a hand lifts the lid") };
  const visual = { ...item.visual, subjects: [
    { id: "p", start: 1, end: 2, label: "metal pot", confidence: 0.95 },
    { id: "q", start: 6, end: 7, label: "glass", confidence: 0.99 },
  ] };
  const [match, absent] = searchVisualEvents([{ ...item, visual }], ["lifting pot lid", "lifting glass lid"], 3);
  assert.equal(match!.results.length, 1);
  assert.deepEqual([match!.results[0]!.start, match!.results[0]!.end], [1, 2]);
  assert.equal(absent!.results.length, 0);
  visual.subjects[0]!.label = "no metal pot";
  assert.equal(searchVisualEvents([{ ...item, visual }], ["lifting pot lid"], 1)[0]!.results.length, 0);
});
