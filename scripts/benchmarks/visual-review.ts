// Run with pnpm exec tsx scripts/benchmarks/visual-review.ts.
// Synthetic development measurements only. The brief-to-actions interpretation is supplied.
import { performance } from "node:perf_hooks";
import { planVisualReview } from "@framekit/runtime";
import { cases, excluded, inputsFor, revision, tolerance } from "../../tests/runtime/planning/visual-review-fixtures.js";

type Scenario = typeof cases[number];
type Inputs = ReturnType<typeof inputsFor>;
type Take = ReturnType<typeof planVisualReview>["candidates"][number];
const strategies = ["independent", "greedy", "distinct", "budget"] as const;
type Strategy = typeof strategies[number];
const overlap = (a: Take, b: Take) => a.sourceDigest === b.sourceDigest
  ? Math.max(0, Math.min(a.endFrame, b.endFrame) - Math.max(a.startFrame, b.startFrame)) / 24 : 0;

function select(s: Scenario, inputs: Inputs, strategy: Strategy) {
  const options = { targetSeconds: s.target, optionalActions: s.optional, excludedLabels: excluded };
  const { candidates, plan, missingActions } = planVisualReview(inputs, revision, s.actions, undefined,
    strategy === "budget" ? options : undefined);
  const chosen: Take[] = [];
  if (strategy === "independent" || strategy === "greedy") {
    // Replay 5216a68c's independent ranking and its greedy overlap-filtered variant.
    candidates.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1)
      || a.mediaId.localeCompare(b.mediaId) || a.startFrame - b.startFrame || a.endFrame - b.endFrame);
    for (const action of s.actions) {
      const take = candidates.find(c => c.action === action
        && (strategy === "independent" || !chosen.some(p => overlap(p, c))));
      if (take) chosen.push(take);
    }
  } else {
    for (const shot of plan.shots) {
      const match = candidates.find(c => c.action === shot.matchedProperties[0] && c.mediaId === shot.sourceIdentity.mediaId
        && c.startFrame === Math.round(shot.range.start * 24) && c.endFrame === Math.round(shot.range.end * 24));
      if (!match) throw new Error("Shot lost its candidate binding");
      chosen.push(match);
    }
  }
  return { chosen, missingActions };
}

function measure(s: Scenario, strategy: Strategy) {
  const inputs = inputsFor(s);
  const { chosen, missingActions } = select(s, inputs, strategy);
  const required = s.actions.filter(a => !s.optional.includes(a));
  const signature = (takes: Take[]) => JSON.stringify(takes.map(t => [t.action, t.sourceDigest, t.startFrame, t.endFrame]));
  let duplicate = 0, irrelevant = 0, card = 0, unsupported = 0, complete = 0, provenance = 0;
  for (const [index, take] of chosen.entries()) {
    duplicate += chosen.slice(0, index).reduce((sum, prior) => sum + overlap(prior, take), 0);
    const source = inputs.find(i => i.understanding.mediaId === take.mediaId)!.understanding;
    const scenes = source.visual!.scenes;
    if (take.sourceDigest === source.sourceIdentity.sourceDigest && scenes.some(c => c.label === take.action
      && c.start * 24 <= take.startFrame && c.end * 24 >= take.endFrame)) provenance++;
    else unsupported++;
    // Fixture truth: a one-frame sighting is inconclusive. All other labeled events are whole takes.
    if (take.endFrame - take.startFrame > 1 && scenes.some(c => c.label === take.action
      && c.start * 24 === take.startFrame && c.end * 24 === take.endFrame)) complete++;
    for (const scene of scenes.filter(c => excluded.includes(c.label!))) {
      const seconds = overlap(take, { ...take, startFrame: scene.start * 24, endFrame: scene.end * 24 });
      irrelevant += seconds;
      if (scene.label === "card") card += seconds;
    }
  }
  const seconds = chosen.reduce((sum, c) => sum + (c.endFrame - c.startFrame) / 24, 0);
  const deviation = Math.abs(seconds - s.target);
  return { required: required.length, covered: required.filter(a => chosen.some(c => c.action === a)).length,
    unsupported, duplicate, irrelevant, card, complete, provenance, shots: chosen.length, deviation,
    within: Number(deviation <= tolerance), missingCorrect: Number(JSON.stringify(missingActions) === JSON.stringify(s.missing ?? [])),
    ordered: Number(chosen.every((c, i) => !i || s.actions.indexOf(c.action) > s.actions.indexOf(chosen[i - 1]!.action))),
    renameStable: Number(signature(chosen) === signature(select(s, inputsFor(s, true), strategy).chosen)),
    reverseStable: Number(signature(chosen) === signature(select(s, [...inputs].reverse(), strategy).chosen)) };
}

for (const strategy of strategies) {
  const rows = cases.map(s => measure(s, strategy));
  const totals: Record<string, number> = {};
  for (const row of rows) for (const [key, value] of Object.entries(row)) totals[key] = (totals[key] ?? 0) + value;
  const start = performance.now();
  for (let n = 0; n < 100; n++) for (const s of cases) select(s, inputsFor(s), strategy);
  // All strategies include shared candidate generation and current default planning.
  console.log(JSON.stringify({ strategy, totals, rows, millisecondsPerSuite: (performance.now() - start) / 100,
    processHighWaterKiB: process.resourceUsage().maxRSS }));
}
