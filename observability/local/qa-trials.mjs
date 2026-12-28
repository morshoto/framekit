import assert from "node:assert/strict";
import { z } from "zod";

const count = z.int().nonnegative();
const identity = z.object({
  caseId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  revision: z.int().positive(),
  buildCommit: z.string().regex(/^[a-f0-9]{40}$/),
});
const measurement = identity.extend({
  state: z.enum(["completed", "timeout", "failed"]),
  elapsedMs: z.number().nonnegative(),
  peakRssKiB: z.int().positive().nullable(),
});
// Project local records onto known fields. Never copy prompts, notes or provider payloads.
const observation = identity.extend({
  interventions: count.nullish().default(null),
  firstPass: z.enum(["approved", "rejected"]).nullish().default(null),
  usage: z.object({ inputTokens: count, outputTokens: count }).nullish().default(null),
  costUsdMicros: count.nullish().default(null),
});

function index(rows, key) {
  const result = new Map(rows.map(row => [key(row), row]));
  assert.ok(result.size === rows.length, "Duplicate trial identity");
  return result;
}

const fixture = row => [row.caseId, row.revision].join(":");
const trial = row => [fixture(row), row.buildCommit].join(":");

function summarize(trials) {
  const matching = predicate => trials.filter(predicate).length;
  function sum(select) {
    const values = trials.map(select);
    if (values.some(value => value == null)) return null;
    return count.parse(values.reduce((a, b) => a + b, 0));
  }
  const totals = {
    attempted: trials.length,
    completed: matching(row => row.state === "completed"),
    timeout: matching(row => row.state === "timeout"),
    failed: matching(row => row.state === "failed"),
    elapsedMs: trials.reduce((total, row) => total + row.elapsedMs, 0),
    peakRssKiB: trials.some(row => row.peakRssKiB === null) ? null : Math.max(...trials.map(row => row.peakRssKiB)),
    interventions: sum(row => row.interventions),
    interventionsObserved: matching(row => row.interventions !== null),
    reviewed: matching(row => row.firstPass !== null),
    firstPassApproved: matching(row => row.firstPass === "approved"),
    inputTokens: sum(row => row.usage?.inputTokens),
    outputTokens: sum(row => row.usage?.outputTokens),
    costUsdMicros: sum(row => row.costUsdMicros),
  };
  return { trials, totals };
}

export function compareTrials(baseline, candidate, observations = []) {
  const reviews = index(z.array(observation).parse(observations), trial);
  function side(rows) {
    const samples = z.array(measurement).nonempty().parse(rows);
    assert.ok(samples.every(row => row.buildCommit === samples[0].buildCommit), "Mixed builds");
    return index(samples.map(row => {
      const key = trial(row);
      const review = reviews.get(key) ?? observation.parse(row);
      reviews.delete(key);
      return { ...row, ...review };
    }), fixture);
  }
  const before = side(baseline);
  const after = side(candidate);
  assert.notEqual(baseline[0].buildCommit, candidate[0].buildCommit, "Expected distinct builds");
  assert.equal(reviews.size, 0, "Unmatched observation");
  assert.deepEqual(new Set(before.keys()), new Set(after.keys()), "Unpaired fixtures");
  return {
    schemaVersion: 1,
    baseline: summarize([...before.values()]),
    candidate: summarize([...before.keys()].map(key => after.get(key))),
  };
}
