import assert from "node:assert/strict";
import test from "node:test";
import { planVisualReview } from "@framekit/runtime";
import { cases, excluded, inputsFor, revision, tolerance } from "./visual-review-fixtures.js";

for (const scenario of cases) {
  test(scenario.brief, () => {
    const run = (inputs: ReturnType<typeof inputsFor>) => {
      const { plan, missingActions } = planVisualReview(inputs, revision, scenario.actions, undefined,
        { targetSeconds: scenario.target, optionalActions: scenario.optional, excludedLabels: excluded });
      assert.deepEqual(missingActions, scenario.missing ?? []);
      assert.deepEqual(plan.shots.flatMap(s => s.matchedProperties), scenario.actions.filter(a => !missingActions.includes(a)));
      const seconds = plan.shots.reduce((sum, shot) => sum + shot.range.end - shot.range.start, 0);
      if (scenario.missing) assert.match(plan.warnings.join(" "), /duration/i);
      else assert.ok(Math.abs(seconds - scenario.target) <= tolerance, String(seconds));
      return plan.shots.map(s => [s.sourceIdentity.sourceDigest, s.range]);
    };
    const original = run(inputsFor(scenario));
    assert.deepEqual(run(inputsFor(scenario).reverse()), original);
    assert.deepEqual(run(inputsFor(scenario, true)), original);
  });
}

test("automatic review avoids replay across labels, explicit selections can repeat", () => {
  const inputs = inputsFor(cases[5]!);
  const { plan, candidates } = planVisualReview(inputs, revision, ["open", "close"]);
  assert.deepEqual(plan.shots.map(s => s.range.start), [0, 4]);
  const choice = candidates[0]!;
  assert.equal(planVisualReview(inputs, revision, ["close"], [choice, choice]).plan.shots.length, 2);
  assert.throws(() => planVisualReview(inputs, revision, ["close"], [{ ...choice, sourceDigest: "wrong" }]));
});

test("preserve required takes even over budget, report uncertain action edges", () => {
  const inputs = inputsFor(cases[3]!);
  inputs[0]!.understanding.visual!.scenes.splice(1, 1);
  const { plan } = planVisualReview(inputs, revision, ["fasten", "release"], undefined, { targetSeconds: 1 });
  assert.equal(plan.shots.length, 2);
  assert.match(plan.warnings.join(" "), /duration/i);
  assert.match(plan.warnings.join(" "), /frame/i);
  assert.deepEqual(plan.shots[0]!.range.durationTime, { value: "1", timescale: "24" });
});

test("decline stale or out-of-coverage observations and preserve fractional frame clocks", () => {
  const inputs = inputsFor(cases[9]!);
  const input = inputs[0]!;
  input.metadata.streams[0]!.frameRate = { value: "30000", timescale: "1001" };
  const run = () => planVisualReview(inputs, revision, ["catch"]);
  const range = run().plan.shots[0]!.range;
  assert.ok(range.start >= 96 && range.end <= 98);
  assert.deepEqual(range.startTime, { value: String(Math.ceil(96 * 30000 / 1001) * 1001), timescale: "30000" });
  const provenance = input.understanding.analysis[0]!.provenance!;
  provenance.ranges = [{ start: 0, end: 90 }];
  assert.deepEqual(run().missingActions, ["catch"]);
  provenance.ranges = [{ start: 0, end: 100 }];
  provenance.source = { ...provenance.source, sourceDigest: "other" };
  assert.deepEqual(run().missingActions, ["catch"]);
});

test("report a conflict separately from absent evidence, preserve intentional repeat with distinct takes", () => {
  const inputs = inputsFor(cases[5]!).slice(0, 1);
  const repeated = planVisualReview(inputs, revision, ["close", "close"]);
  assert.deepEqual(repeated.plan.shots.map(s => s.range.start), [0, 4]);
  inputs[0]!.understanding.visual!.scenes.pop();
  const { plan, missingActions } = planVisualReview(inputs, revision, ["open", "close"]);
  assert.deepEqual(missingActions, []);
  assert.equal(plan.shots.length, 1);
  assert.match(plan.warnings.join(" "), /distinct interval/);
});

test("many optional takes cannot crowd out the only required interval", () => {
  const inputs = inputsFor(cases[9]!);
  inputs[0]!.understanding.visual!.scenes = [
    ...Array.from({ length: 64 }, (_, i) => ({ id: String(i), label: "cutaway", start: i, end: i + 1, confidence: .9 })),
    { id: "whole", label: "demonstration", start: 0, end: 64, confidence: .8 },
  ];
  const { plan } = planVisualReview(inputs, revision, ["cutaway", "demonstration"], undefined,
    { targetSeconds: 64, optionalActions: ["cutaway"] });
  assert.deepEqual(plan.shots.flatMap(s => s.matchedProperties), ["demonstration"]);
});

test("an excluded title starting at a fractional frame boundary leaves the adjacent take intact", () => {
  const inputs = inputsFor(cases[9]!);
  inputs[0]!.metadata.streams[0]!.frameRate = { value: "30000", timescale: "1001" };
  inputs[0]!.understanding.visual!.scenes = [
    { id: "a", label: "display", start: 0, end: .5005 },
    { id: "b", label: "title", start: .5005, end: 2 },
  ];
  const result = planVisualReview(inputs, revision, ["display"], undefined, { excludedLabels: ["title"] });
  assert.equal(result.candidates[0]?.endFrame, 15);
});

test("exclusions follow the bytes across names, including explicit trims", () => {
  const inputs = inputsFor(cases[5]!);
  const copy = inputs[1]!;
  copy.understanding.sourceIdentity.sourceDigest = "sha256:" + copy.understanding.sourceIdentity.sourceDigest;
  inputs[0]!.understanding.visual!.scenes.push({ id: "card", label: "title", start: 1, end: 2 });
  const policy = { excludedLabels: ["title"] };
  const review = planVisualReview(inputs, revision, ["open"], undefined, policy);
  assert.deepEqual(review.missingActions, ["open"]);
  assert.throws(() => planVisualReview(inputs, revision, ["open"], [{
    mediaId: copy.understanding.mediaId, sourceDigest: copy.understanding.sourceIdentity.sourceDigest!,
    action: "open", startFrame: 0, endFrame: 48,
  }], policy), /INVALID_VISUAL_SELECTION/);
});

test("spoken instructions do not confirm a visual event or suppress a timed take", () => {
  const inputs = inputsFor(cases[4]!);
  const { missingActions, plan } = planVisualReview(inputs, revision, ["reset", "connect"]);
  assert.deepEqual(missingActions, ["reset"]);
  assert.deepEqual(plan.shots.flatMap(s => s.matchedProperties), ["connect"]);
  assert.equal(plan.shots[0]?.evidence, undefined);
});

test("reserve the shot budget for required actions and explain omissions", () => {
  const inputs = inputsFor(cases[2]!);
  const policy = { maxShots: 1, targetSeconds: 2, optionalActions: ["STATION"], excludedLabels: ["train"] };
  const result = planVisualReview(inputs, revision, ["station", "train", "summit"], undefined, policy);
  assert.deepEqual(result.plan.shots.map(shot => shot.matchedProperties), [["summit"]]);
  assert.deepEqual(result.omittedActions, ["station", "train"]);
  assert.deepEqual(result.excludedActions, ["train"]);
  assert.equal(result.durationMet, true);
  assert.deepEqual(result.alternatives.map(take => take.mediaId), [inputs[1]!.understanding.mediaId]);
  assert.throws(() => planVisualReview(inputs, revision, ["station"], result.candidates.slice(0, 2), policy), /maxShots/);
});

test("first proposal accounts for each occurrence and separates uncertain from absent evidence", () => {
  const actions = ["mark", "hold", "MARK", "clear", "credit", "missing"];
  const inputs = inputsFor({ brief: "Mark twice around a hold", actions, optional: [], target: 4,
    sources: [[["mark", 0, 1], ["mark", 4, 5], ["hold", 1, 3], ["clear", 6, 6 + 1 / 24], ["credit", 7, 8]]] });
  const result = planVisualReview(inputs, revision, actions, undefined, { targetSeconds: 4, excludedLabels: ["credit"] });
  assert.deepEqual(result.plan.shots.map(row => row.range.start), [0, 1, 4, 6]);
  assert.deepEqual(result.actionCoverage.map(row => row.action), actions);
  assert.deepEqual(result.actionCoverage.map(row => row.status),
    ["supported", "supported", "supported", "ambiguous", "excluded", "missing"]);
  assert.deepEqual(result.actionCoverage.map(row => row.shotOrder), [1, 2, 3, 4, undefined, undefined]);
  assert.equal(result.durationMet, false);
});

test("one matching take cannot support two requested occurrences", () => {
  const result = planVisualReview(inputsFor(cases[9]!), revision, ["catch", "catch"]);
  assert.deepEqual(result.actionCoverage.map(row => row.status), ["supported", "ambiguous"]);
  assert.equal(result.actionCoverage[1]?.shotOrder, undefined);
});

test("omitted actions do not interrupt otherwise contiguous playback", () => {
  const actions = ["open", "credit", "close"];
  const inputs = inputsFor({ brief: "Skip credits", actions, target: 2, optional: [],
    sources: [[["open", 0, 1], ["open", 4, 5], ["close", 5, 6]]] });
  const result = planVisualReview(inputs, revision, actions, undefined, { excludedLabels: ["credit"] });
  assert.deepEqual(result.plan.shots.map(shot => shot.range.start), [4, 5]);
});

test("mixed-case repeated plan labels replay against their original candidates", () => {
  const actions = ["Mark", "mark"];
  const inputs = inputsFor({ brief: "Repeat", actions, target: 2, optional: [],
    sources: [[["mark", 0, 1], ["mark", 4, 5]]] });
  const first = planVisualReview(inputs, revision, actions);
  const selections = first.candidates.map((take, i) => ({ ...take, action: first.plan.shots[i]!.matchedProperties[0]! }));
  const replay = planVisualReview(inputs, revision, actions, selections);
  assert.deepEqual(replay.plan.shots.map(shot => shot.range), first.plan.shots.map(shot => shot.range));
});

test("reserve playback time for later required actions during pruning", () => {
  const actions = ["open", "finish"];
  const inputs = inputsFor(cases[9]!);
  const scenes = inputs[0]!.understanding.visual!;
  scenes.scenes = [
    ...Array.from({ length: 64 }, (_, i) => ({ id: "open-" + i, label: "open", start: i / 2, end: i / 2 + 2, confidence: .95 })),
    { id: "short", label: "open", start: 35, end: 36, confidence: .85 },
    ...Array.from({ length: 66 }, (_, i) => ({ id: "finish-" + i, label: "finish", start: 40 + i / 2, end: 43 + i / 2, confidence: .9 })),
  ];
  const plan = () => planVisualReview(inputs, revision, actions, undefined, { targetSeconds: 4 }).plan;
  const first = plan();
  assert.deepEqual(first.shots.map(shot => shot.range.end - shot.range.start), [1, 3]);
  const limited = planVisualReview(inputs, revision, actions, undefined, { targetSeconds: 2, maxShots: 1 });
  assert.deepEqual(limited.plan.shots.map(shot => shot.range.end - shot.range.start), [2]);
  // A shorter ending changes the minimum budget but cannot form a
  // four-second cut with either available opening.
  scenes.scenes.push({ id: "quick", label: "finish", start: 80, end: 81, confidence: .99 });
  assert.deepEqual(plan().shots, first.shots);
  scenes.scenes.reverse();
  assert.deepEqual(plan().shots, first.shots);
});

test("keep a compatible prefix for a required finish", () => {
  const inputs = inputsFor(cases[9]!);
  const actions = [...Array.from({ length: 7 }, (_, i) => "a" + i), "finish"];
  let id = 0;
  const scene = (label: string, start: number, end: number, confidence: number) =>
    ({ id: String(id++), label, start, end, confidence });
  inputs[0]!.understanding.visual!.scenes = [
    ...Array.from({ length: 6 }, (_, i) => [
      scene("a" + i, i, i + 1, .95),
      scene("a" + i, 40 + i * 2, 41 + i * 2, .85),
    ]).flat(),
    scene("a6", 60, 62, .95),
    scene("a6", 6, 7, .9),
    ...[10, 15, 20].map(end => scene("finish", 0, end, .9)),
  ];
  const { plan } = planVisualReview(inputs, revision, actions, undefined, { targetSeconds: 18, maxShots: 8 });
  assert.deepEqual(plan.shots.map(shot => shot.matchedProperties[0]), actions);
  assert.equal(plan.shots[7]!.range.end, 10);
});
