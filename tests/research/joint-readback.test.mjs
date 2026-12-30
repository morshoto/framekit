import assert from "node:assert/strict";
import test from "node:test";
import { simulate } from "./team-d/recovery.mjs";
import { expected } from "./team-e/oracle.mjs";
import { checkSilentReadback } from "./joint-readback.mjs";

for (const fixture of ["micro", "silent-680"]) {
  for (const operation of ["marker", "trim"]) {
    test(`${fixture} ${operation} reopened toy rows agree with the independent timeline oracle`, () => {
      const trial = simulate(fixture, operation === "trim" ? "trim-one-frame" : operation, "none");
      const oracle = expected(fixture, operation).timeline;
      checkSilentReadback(trial, oracle, fixture, operation);
      for (const corrupt of [
        t => { t.fixtureId = fixture === "micro" ? "silent-680" : "micro"; },
        t => { t.operation = operation === "marker" ? "trim-one-frame" : "marker"; },
        t => delete t.fixtureId,
        t => delete t.operation,
        t => t.observed.reverse(),
        t => t.observed[0].sourceIn++,
        t => t.observed.at(-1).endFrame++,
        t => t.observed[0].marker = 7,
        t => delete t.observed[0].sourceDigest,
        t => t.siblingsAfter.unrelated = "changed",
        t => t.cloneSiblings.adjacent = "changed",
        t => t.originalAfter = "changed",
        t => t.status = "restored",
        t => { delete t.originalAfter; delete t.baselineRevision; },
        t => { t.originalAfter = t.baselineRevision = "unknown"; },
        t => { delete t.siblingsAfter; delete t.siblingsBefore; delete t.cloneSiblings; },
        ...["adjacent", "unrelated"].map(key => t => {
          for (const siblings of [t.siblingsBefore, t.siblingsAfter, t.cloneSiblings]) delete siblings[key];
        }),
      ]) {
        const copy = structuredClone(trial);
        corrupt(copy);
        assert.throws(() => checkSilentReadback(copy, oracle, fixture, operation), assert.AssertionError);
      }
    });
  }
}
