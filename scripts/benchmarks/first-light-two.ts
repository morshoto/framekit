import { compareLinkedCut } from "./first-light.js";

type Reference = {
  revision: string;
  event: string;
  project: string;
  sourceUrl: string;
  sourceDigest: string;
  shots: readonly (readonly [number, number])[];
};

// Single linked source, repeated in editorial order. The expected ranges come
// from the reviewed proposal, never from the XML being examined.
export function compareSecondCut(xml: string, expected: Reference, actualSourceDigest: string) {
  return compareDocument(xml, expected, actualSourceDigest);
}

type Target = NonNullable<Parameters<typeof compareLinkedCut>[3]>;

// Require separate destination and foreground observations for an editor export.
// The document can corroborate the event and project, but not the library UID.
export function compareSecondReadback(xml: string, expected: Reference, actualSourceDigest: string,
  destination: Target, active: Target) {
  for (const field of ["library", "event", "project", "sequence"] as const) {
    const id = destination?.[field];
    if (typeof id !== "string" || !id.trim() || active?.[field] !== id) throw new Error("FIRST_LIGHT_II: target");
  }
  return compareDocument(xml, expected, actualSourceDigest, active);
}

function compareDocument(xml: string, expected: Reference, actualSourceDigest: string, active?: Target) {
  if (!expected.revision.trim() || !expected.event.trim() || !expected.project.trim() ||
      !expected.sourceUrl.startsWith("file:///") || !/^[a-f0-9]{64}$/.test(expected.sourceDigest) ||
      expected.sourceDigest !== actualSourceDigest) throw new Error("FIRST_LIGHT_II: source or revision");
  if (expected.shots.length !== 9 || expected.shots.some(([start, frames]) =>
    !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(frames) || frames <= 0)) {
    throw new Error("FIRST_LIGHT_II: invalid occurrences");
  }
  const cut = compareLinkedCut(xml, expected.sourceUrl, { ...expected, frames: 680 }, active);
  return { scope: cut.scope, clips: cut.clips, cuts: cut.clips - 1, frames: cut.frames };
}

const routes = ["gui-xml", "cli", "xml-free", "hybrid"] as const;
const scenarios = ["cold-launch", "missing-library", "other-active", "focus-loss", "duplicate-request",
  "disconnect", "worker-death", "editor-exit", "restart"] as const;

export interface Trial {
  route: typeof routes[number];
  scenario: typeof scenarios[number];
  mode: "simulation" | "assisted" | "automatic";
  build: string;
  job: string;
  attempt: string;
  revision: string;
  target: string;
  elapsedMs: number;
  focusChanges: number;
  interventions: number;
  dispatches: number;
  projects: number;
  lastStage: string;
  evidence: readonly string[];
  wrongTarget: boolean;
  priorChanged: boolean;
  lateEffect: boolean;
}

// A trace can disqualify a route. It cannot independently prove playback,
// restoration, readback or no late execution. Keep those gates with native QA.
export function routeMatrix(input: readonly Trial[]) {
  const attempts = new Set<string>();
  for (const trial of input) {
    if (!routes.includes(trial.route) || !scenarios.includes(trial.scenario) ||
        !["automatic", "simulation", "assisted"].includes(trial.mode) ||
        !trial.evidence.length || ![trial.build, trial.job, trial.attempt, trial.revision, trial.target,
          trial.lastStage, ...trial.evidence].every(value => typeof value === "string" && value.trim()) ||
        ![trial.elapsedMs, trial.focusChanges, trial.interventions, trial.dispatches, trial.projects]
          .every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error("FIRST_LIGHT_II: invalid trial");
    const key = JSON.stringify([trial.job, trial.attempt]);
    if (attempts.has(key)) throw new Error("FIRST_LIGHT_II: duplicate attempt");
    attempts.add(key);
  }
  return routes.flatMap(route => scenarios.map(scenario => {
    const rows = input.filter(t => t.route === route && t.scenario === scenario);
    const unsafe = rows.some(t => t.wrongTarget || t.priorChanged || t.lateEffect || t.dispatches > 1 || t.projects > 1);
    return {
      route, scenario, verdict: unsafe ? "FAIL" : "BLOCKED", trials: rows.length,
      simulated: rows.filter(t => t.mode === "simulation").length,
      assisted: rows.filter(t => t.mode === "assisted").length,
      automatic: rows.filter(t => t.mode === "automatic").length,
      unattended: rows.filter(t => t.mode === "automatic" && t.interventions === 0).length,
      elapsedMs: rows.length ? rows.reduce((sum, t) => sum + t.elapsedMs, 0) : null,
      focusChanges: rows.length ? rows.reduce((sum, t) => sum + t.focusChanges, 0) : null,
      interventions: rows.length ? rows.reduce((sum, t) => sum + t.interventions, 0) : null,
    };
  }));
}
