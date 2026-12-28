import { denials, faults, simulate } from "./recovery.mjs";

const cases = [];
for (const fixture of ["micro", "silent-680"]) {
  for (const operation of ["marker", "trim-one-frame"]) {
    for (const fault of ["none", ...faults]) cases.push(simulate(fixture, operation, fault));
  }
}
for (const fault of denials) cases.push(simulate("micro", "marker", fault));

const totals = { "verified-toy": 0, restored: 0, denied: 0 };
const failures = {
  crash: "SIGKILL", "disk-full": "SQLITE_FULL", "interrupted-copy": "incomplete-copy",
  concurrent: "changed-copy", "invalid-relationship": "SQLITE_CONSTRAINT_FOREIGNKEY",
  "sibling-drift": "collateral",
};
for (const c of cases) {
  const status = c.fault === "none" ? "verified-toy" : denials.includes(c.fault) ? "denied" : "restored";
  const dispatch = status !== "denied" && !["interrupted-copy", "concurrent"].includes(c.fault);
  if (c.status !== status || !c.discarded || c.attempts !== Number(dispatch) ||
      (status === "restored" && (c.failure !== failures[c.fault] || c.restoredDigest !== c.baselineRevision)) ||
      (c.fault === "crash" && !c.hotJournal)) {
    throw new Error("Unexpected toy outcome: " + c.fault);
  }
  totals[c.status]++;
}

console.log(JSON.stringify({
  provenance: "toy SQLite with mocked ownership", build: "toy-A", macOS: "toy-os", model: "toy-1",
  node: process.version, sqlite: process.versions.sqlite, fps: 24,
  decisions: { toy: "GO", nativeClone: "BLOCKED", production: "NO-GO" },
  unknowns: ["native model compatibility", "ownership proof", "UI freshness", "native recovery and editability"],
  totals, cases,
}));
