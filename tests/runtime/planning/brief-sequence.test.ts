import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseBriefSequence } from "../../../packages/runtime/src/planning/brief-sequence.js";

function take(id: string, score: number, frames: number) {
  return { id, digest: id, start: 4, end: 4 + frames, protectedStart: 6, protectedEnd: 2 + frames, score };
}

test("joint selection gives a required later event its only usable source and trims handles", () => {
  const events = [
    { name: "open", required: true, candidates: [take("shared", 1, 26), take("other", 0.9, 26)] },
    { name: "optional", required: false, candidates: [take("extra", 1, 20)] },
    { name: "close", required: true, candidates: [take("shared", 0.8, 25)] },
  ];
  const result = chooseBriefSequence(events, 48, 48);
  assert.equal(result.status, "proposed");
  if (result.status !== "proposed") return;
  assert.deepEqual(result.shots.map(s => s.take.id), ["other", "shared"]);
  assert.equal(result.shots.reduce((n, s) => n + s.end - s.start, 0), 48);
  assert.ok(result.shots.every(s => s.start <= s.take.protectedStart && s.end >= s.take.protectedEnd));
  assert.deepEqual(chooseBriefSequence(events.map(e => ({ ...e, candidates: [...e.candidates].reverse() })), 48, 48), result);
});

test("missing, duplicate-only and infeasible events cannot produce an approval-ready sequence", () => {
  const event = { name: "first", required: true, candidates: [take("only", 0.9, 25)] };
  assert.equal(chooseBriefSequence([event, { ...event, name: "last" }], 48, 48).status, "needs-input");
  assert.equal(chooseBriefSequence([event], 1, 20).status, "needs-input");
  assert.equal(chooseBriefSequence([event], 30, 40).status, "needs-input");
  assert.deepEqual(chooseBriefSequence([{ ...event, candidates: [] }], 1, 25).missing, ["first"]);
});
