import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { truth } from "../team-b/accuracy.mjs";
import { corpus } from "./corpus.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const hash = value => sha(JSON.stringify(value));

// Independent answer tables use Team B's frame coordinates, not the writer's rows.
function oracle({ fixtureId, id }) {
  const { rows } = truth(fixtureId);
  const micro = fixtureId === "micro";
  const project = clips => ({
    order: clips.map(c => c.occurrenceId),
    ...Object.fromEntries(clips.map(c => [c.occurrenceId, c])),
  });
  const siblings = {
    adjacent: project([{ ...rows[0], project: "adjacent", occurrenceId: "a" }]),
    unrelated: project([{ ...rows[0], project: "unrelated", occurrenceId: "u", sourceDigest: sha("other") }]),
  };
  const full = project(rows);
  const shorter = project(rows.slice(0, -1));
  const last = rows.at(-1);
  const half = micro ? 12 : 40;
  const attach = (kind, data) => ({ ...full, [kind]: { kind, anchor: "o1", ...data } });
  const pairs = {
    E01: [null, project([])],
    E02: [project([]), project(rows.slice(0, 1))],
    E03: [project(rows.slice(0, 1)), project(rows.slice(0, 2))],
    E04: [full, { ...full, [last.occurrenceId]: { ...last,
      source: micro ? [24, 47] : [768, 807], timeline: micro ? [24, 47] : [640, 679] } }],
    E05: [full, project([
      { ...rows[0], source: [0, half], timeline: [0, half] },
      { ...rows[0], occurrenceId: "tail", source: [half, 2 * half], timeline: [half, 2 * half] },
      ...rows.slice(1),
    ])],
    E06: [full, attach("title", { text: "Toy", lane: 1, timeline: [0, 12] })],
    E07: [full, attach("bgm", { lane: -1, sourceDigest: sha("toy-audio"), source: [0, 24], timeline: [0, 24] })],
    E08: [full, attach("marker", { frame: 6 })],
    E09: [full, shorter],
    E10: [shorter, full],
    T01: [full, attach("transition", { to: "o2", timeline: micro ? [22, 26] : [78, 82] })],
    C01: [full, attach("connected-clip", { lane: 1, sourceDigest: rows[0].sourceDigest,
      source: [12, 24], timeline: [4, 16] })],
    N01: [full, full],
  };
  return pairs[id].map(P => P ? { ...siblings, P } : siblings);
}

// Reallocate physical keys on each simulated open. Resolve order through
// those keys before dropping volatile fields, so rewiring remains visible.
function persist(store, epoch) {
  let key = epoch * 100;
  return Object.entries(store).map(([project, { order, ...objects }]) => {
    const rows = Object.entries(objects).map(([id, value]) => ({ rowId: ++key, id, value: structuredClone(value) }));
    const keys = new Map(rows.map(r => [r.id, r.rowId]));
    return { project, rows, order: order.map(id => keys.get(id) ?? null),
      timestamp: epoch, cache: sha(project + epoch) };
  });
}

function normalize(raw) {
  if (!Array.isArray(raw)) return null;
  const store = {};
  const physical = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const { project, rows, order } = entry;
    if (!["P", "adjacent", "unrelated"].includes(project) || Object.hasOwn(store, project) ||
        !Array.isArray(rows) || !Array.isArray(order)) return null;
    const logical = new Set(["order"]);
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.rowId) || row.rowId <= 0 || physical.has(row.rowId) ||
          typeof row.id !== "string" || !row.id || logical.has(row.id) || !row.value) return null;
      physical.add(row.rowId);
      logical.add(row.id);
    }
    const ids = new Map(rows.map(row => [row.rowId, row.id]));
    if (new Set(order).size !== order.length || order.some(key => !ids.has(key))) return null;
    store[project] = { order: order.map(key => ids.get(key)),
      ...Object.fromEntries(rows.map(row => [row.id, row.value])) };
  }
  return store;
}

function changes(before, after) {
  const result = [];
  for (const project of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = before[project];
    const b = after[project];
    if (!a || !b) {
      result.push({ project, key: "project", before: a ?? null, after: b ?? null });
      continue;
    }
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!equal(a[key], b[key])) result.push({ project, key, before: a[key] ?? null, after: b[key] ?? null });
    }
  }
  return result;
}

export function replay(sample, run) {
  const raw = { before: persist(sample.before, run * 3), after: persist(sample.after, run * 3 + 1) };
  const restored = normalize(raw.after);
  raw.reopened = restored && persist(restored, run * 3 + 2);
  const fingerprints = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v && hash(v)]));
  return verify(sample, { raw, fingerprints });
}

// Recompute verdicts from serialized evidence. Never trust saved summaries.
export function verify(sample, { raw, fingerprints }) {
  const [start, end] = oracle(sample);
  const expected = changes(start, end);
  const unknown = { status: "unknown", raw, fingerprints, expected, observed: null };
  for (const phase of ["before", "after", "reopened"]) {
    if (!raw?.[phase] || fingerprints?.[phase] !== hash(raw[phase])) return unknown;
  }
  const before = normalize(raw.before);
  const after = normalize(raw.after);
  const reopened = normalize(raw.reopened);
  if (!before || !after || !reopened) return unknown;
  const observed = changes(before, after);
  const reopenChanges = changes(after, reopened);
  const collateral = [...new Set([...observed, ...reopenChanges].map(c => c.project).filter(p => p !== "P"))];
  const match = equal(before, start) && equal(after, end) && reopenChanges.length === 0;
  return { status: match ? "match" : "mismatch", expected, observed, reopenChanges, collateral, fingerprints, raw };
}

function controls(base) {
  const faults = {
    adjacent: s => { s.after.adjacent.order = []; },
    unrelated: s => { s.after.unrelated.u.source[0]++; },
    swap: s => s.after.P.order.reverse(),
    duplicate: s => { s.after.P.order = ["o1", "o1"]; },
    dangling: s => { s.after.P.order = ["o1", "missing"]; },
    missedTrim: s => { s.after = s.before; },
  };
  return Object.entries(faults).map(([fault, inject]) => {
    const sample = structuredClone(base);
    inject(sample);
    return { fault, fixtureId: sample.fixtureId, id: sample.id, ...replay(sample, 1) };
  });
}

export function matrix() {
  const samples = corpus();
  const cases = samples.map(sample => {
    const { fixtureId, id, operation, variant } = sample;
    const runs = [1, 2].map(run => replay(sample, run));
    const repeatable = runs.every(r => r.status === "match") && equal(runs[0].observed, runs[1].observed);
    return { fixtureId, id, operation, variant, repeatable, runs };
  });
  return {
    provenance: "simulation", fcp: "toy-A", macOS: "toy-os", fps: 24,
    baselineRevision: "8eff9ce1e064229c6f057580ce750176e467da98",
    confounders: ["rowId", "timestamp", "cache"], canonical: false, native: "BLOCKED",
    unknowns: ["native field meanings", "editor freshness", "real Undo persistence", "transition handles"],
    cases, controls: samples.filter(s => s.id === "E04").flatMap(controls),
  };
}

// The CLI accepts exactly this pinned synthetic experiment. Rebuilding the
// complete matrix also binds labels, controls, and run-specific volatile data.
function verifyExport() {
  const reference = matrix();
  let saved;
  try {
    saved = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
  if (!equal(saved, reference) || !saved.cases.every(c => c.repeatable)) return null;
  const runs = saved.cases.flatMap(c => c.runs);
  const falseConfirmations = saved.controls.filter(c => c.status === "match").length;
  if (falseConfirmations) return null;
  return { cases: saved.cases.length, runs: runs.length, controls: saved.controls.length, falseConfirmations };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = process.argv.length === 2 ? matrix()
    : process.argv.length === 3 && process.argv[2] === "verify" ? verifyExport() : null;
  if (result) console.log(JSON.stringify(result));
  else {
    console.error("Incomplete or inconsistent Team C evidence");
    process.exitCode = 1;
  }
}
