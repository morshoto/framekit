import assert from "node:assert/strict";
import { test } from "node:test";
import { observedWindow, proposeActionRange } from "../../../packages/runtime/src/planning/action-range.js";

const frame = { value: "1", timescale: "24" };
function example(start: number) {
  const action = { id: "start", label: "lifting bottle", start, end: start + 2, confidence: 0.96 };
  return { action, duration: 30, frame, margin: 0.25, speech: [], scenes: [action,
    { ...action, id: "continue", start: start + 2, end: start + 4, label: "lifting the bottle" }],
    quality: [{ kind: "blur" as const, start: start + 1, end: start + 3, confidence: 1, reason: "artistic" }] };
}

test("source proposals follow shifted action, preserve deliberate softness and expose excluded spans", () => {
  for (const start of [2.1, 18.6]) {
    const result = proposeActionRange(example(start));
    assert.equal(result.status, "proposed");
    if (result.status !== "proposed") return;
    assert.equal(result.range.start, Math.floor((start - 0.25) * 24) / 24);
    assert.equal(result.range.end, Math.ceil((start + 4.25) * 24) / 24);
    assert.equal(result.excluded.length, 2);
    assert.equal(result.protected.action.end, start + 4);
    assert.equal(result.quality.length, 1);
  }
});

test("speech, intentional pauses, transitive protection and fractional clocks survive rounding", () => {
  const item = example(4);
  const result = proposeActionRange({ ...item, frame: { value: "1001", timescale: "30000" },
    speech: [{ start: 1, end: 2.2 }, { start: 2, end: 4.1 }, { start: 8, end: 9 }] });
  assert.equal(result.status, "proposed");
  if (result.status !== "proposed") return;
  assert.ok(result.range.start < 1 && result.range.end > 9);
  assert.equal(BigInt(result.range.startTime.value) % 1001n, 0n);
  assert.equal(result.protected.speech.length, 3);
});

test("weak observations and impossible source clocks abstain, unrelated actions stay separate", () => {
  const item = example(7);
  assert.equal(proposeActionRange({ ...item, action: { ...item.action, confidence: 0.3 } }).status, "review");
  assert.equal(proposeActionRange({ ...item, duration: 8 }).status, "review");
  assert.equal(proposeActionRange({ ...item, frame: { value: "0", timescale: "30" } }).status, "review");
  const proposal = proposeActionRange({ ...item, scenes: [item.action, { ...item.scenes[1]!, label: "packing bottle" }] });
  assert.equal(proposal.status, "proposed");
  if (proposal.status === "proposed") assert.equal(proposal.protected.action.end, 9);
});

test("nested descriptions never shorten the outer action", () => {
  const input = example(1);
  const outer = { ...input.action, end: 5 };
  const proposal = proposeActionRange({ ...input, action: outer, scenes: [outer, { ...outer, id: "inner", start: 2, end: 3 }] });
  assert.equal(proposal.status, "proposed");
  if (proposal.status === "proposed") assert.deepEqual(proposal.protected.action, { start: 1, end: 5 });
});

test("measured activity follows frozen silent borders and rejects ambiguity", () => {
  const action = { start: 9, end: 16 };
  assert.equal(observedWindow({ start: 4, end: 16 }, [{ start: 0, end: 8 }, { start: 10, end: 20 }], 20,
    [{ start: 0, end: 1 }, { start: 19, end: 20 }]), undefined);
  const holds = [{ start: 0, end: 7 }, { start: 14, end: 20 }];
  assert.deepEqual(observedWindow(action, holds, 20, holds), { start: 7, end: 14 });
  assert.deepEqual(observedWindow({ start: 11, end: 18 }, holds.map(x => ({ start: x.start + 2, end: x.end + 2 })), 22, holds.map(x => ({ start: x.start + 2, end: x.end + 2 }))), { start: 9, end: 16 });
  assert.equal(observedWindow(action, [holds[0]!], 20, holds), undefined);
  assert.equal(observedWindow(action, [holds[0]!, { start: 10, end: 11 }, holds[1]!], 20, [...holds, { start: 10, end: 11 }]), undefined);
  assert.equal(observedWindow({ start: 15, end: 18 }, holds, 20, holds), undefined);
  assert.equal(observedWindow(action, holds, 19, holds), undefined);
});

test("sampled one-off actions keep a full observation interval of lead-in bounded by cuts", async () => {
  const { protectOnset } = await import("@framekit/runtime");
  assert.equal(protectOnset(1, 0.5, []), 0.5);
  assert.equal(protectOnset(1, 0.5, [{ start: 0.75, cut: true }]), 0.75);
  assert.equal(protectOnset(0.1, 0.5, []), 0);
  assert.equal(protectOnset(1, 0.5, [{ start: 1, cut: true }]), 1);
});
