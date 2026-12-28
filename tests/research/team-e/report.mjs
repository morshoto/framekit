import { observation, toIr } from "./mapping.mjs";
import { compare, plan } from "./plans.mjs";
import { expected } from "./oracle.mjs";
import { compareXml, reference } from "./reference.mjs";

const cases = [];
for (const fixtureId of ["micro", "silent-680", "connected"]) {
  for (const operation of ["marker", "trim", "reorder"]) {
    if (fixtureId === "connected" && operation === "reorder") continue;
    const proposal = plan(observation(fixtureId), { operation, revision: "r1" });
    const oracle = expected(fixtureId, operation);
    cases.push({
      fixtureId, operation, plan: proposal, expected: oracle,
      comparison: compare(oracle, proposal.predicted),
      xmlReference: compareXml(proposal.predicted.timeline, reference(fixtureId, operation)),
    });
  }
}
const faults = {
  wrongSource: x => x.timeline.resources[0].sourceDigest = "f".repeat(64),
  oneFrame: x => x.timeline.sequence.occurrences[0].durationTime.value = "23",
  lostConnection: x => delete x.timeline.sequence.occurrences.at(-1).attachedTo,
  unrelatedProject: x => x.raw.siblings.unrelated = "changed",
};
const controls = Object.entries(faults).map(([fault, inject]) => {
  const candidate = toIr(observation("connected"));
  inject(candidate);
  return { fault, ...compare(expected("connected"), candidate) };
});
console.log(JSON.stringify({
  provenance: "simulation", fcp: "toy-A", macOS: "toy-os", fps: 24,
  baselineRevision: "70d4e33c99fc99366d65da5776a91133350e697e",
  native: "BLOCKED", canonical: false, unknowns: ["native persistence", "editor freshness", "opaque fields"],
  cases, controls,
}));
