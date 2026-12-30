// Team A research only. No database, arbitrary input path or adapter entry point.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";

const evidence = "../../fixtures/final-cut-sqlite-inspection.json";
const sample = JSON.parse(readFileSync(new URL(evidence, import.meta.url), "utf8"));
const digest = value => createHash("sha256").update(value).digest("hex");
const model = digest("toy-model-1");

function fixture(id, durations) {
  let offset = 0;
  const expected = durations.map((duration, index) => {
    const start = durations.length === 2 ? index * 24 : index * 96;
    const row = {
      project: "P", occurrenceId: "o" + (index + 1),
      sourceDigest: digest("toy-source-S"),
      source: [start, start + duration], timeline: [offset, offset + duration],
    };
    offset += duration;
    return row;
  });
  return { id, fps: 24, audio: false, expected, observed: structuredClone(expected) };
}

export function inventory(label) {
  if (!["A", "B"].includes(label)) throw new Error("Expected toy build A or B");
  return {
    provenance: "simulation", fcp: "toy-" + label, macOS: "toy-os",
    baselineRevision: "8704300c3fb4ce4158d77b2fa1fc8f9d9fb9db6d",
    evidence, operation: "unchanged", crossBuildStability: "BLOCKED",
    scopes: [
      { scope: "library", kind: "flexolibrary", capture: null },
      { scope: "event", kind: "fcpevent", capture: null },
      { scope: "project", kind: null, capture: null },
    ],
    schema: {
      cookie: sample.schemaVersion, userVersion: sample.userVersion,
      tables: sample.tables.map(t => t.sql).sort(), indexes: null,
    },
    collections: sample.collectionRows.map(({ primaryKey, type, metadataId }) =>
      ({ primaryKey, type, metadataId })),
    metadata: sample.metadataRows.map(({ primaryKey, collectionId, bytes, archive }) =>
      ({ primaryKey, collectionId, bytes, archive })),
    relationships: [
      { fields: "ZCOLLECTION.ZMETADATA ↔ ZCOLLECTIONMD.ZCOLLECTION", confidence: "sample reciprocal 4/2" },
      { fields: "ZCATALOGROOT.ZMETADATA ↔ ZCATALOGROOTMD.ZCATALOG", confidence: "inferred" },
      { fields: "Z_3CHILDCOLLECTIONS parent/child → ZCOLLECTION", confidence: "inferred" },
    ],
    unknowns: ["physical project store", "index coverage", "archive keys and units",
      "occurrence to asset", "editor freshness", "real model and build"],
    model,
    snapshot: { consistent: true, database: digest("toy-db"), wal: digest("toy-wal"), shm: digest("toy-shm") },
    fixtures: [fixture("micro", [24, 24]), fixture("silent-680", [80, 80, 80, 80, 80, 80, 80, 80, 40])],
  };
}

const observationKeys = ["metadata", "relationships", "collections"];

const nonempty = value => typeof value === "string" && value.trim().length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const range = value => Array.isArray(value) && value.length === 2 &&
  count(value[0]) && count(value[1]) && value[0] < value[1];

function validObservation(row) {
  return nonempty(row?.project) && nonempty(row.occurrenceId) && nonempty(row.sourceDigest) &&
    range(row.source) && range(row.timeline);
}

// Array.every skips holes, unlike the JSON interface which receives null.
function completeRows(rows, valid) {
  for (const row of rows) if (!valid(row)) return false;
  return true;
}

function completeEvidence(x, oracle) {
  if (!equal(Object.keys(x).sort(), Object.keys(oracle).sort())) return false;
  const fixedKeys = ["provenance", "baselineRevision", "evidence", "scopes",
    "operation", "unknowns", "crossBuildStability"];
  if (!fixedKeys.every(key => equal(x[key], oracle[key]))) return false;
  if (![x.fcp, x.macOS].every(nonempty)) return false;
  if (!observationKeys.every(key => Array.isArray(x[key]) && x[key].length)) return false;

  if (!completeRows(x.metadata, row => count(row?.primaryKey) && count(row.collectionId) &&
      count(row.bytes) && nonempty(row.archive))) return false;
  if (!completeRows(x.collections, row => count(row?.primaryKey) && count(row.metadataId) &&
      nonempty(row.type))) return false;
  if (!completeRows(x.relationships, row => nonempty(row?.fields) && nonempty(row.confidence))) return false;

  const schema = x.schema;
  if (!Array.isArray(schema?.tables) || !schema.tables.length || !completeRows(schema.tables, nonempty) ||
      !(schema.indexes === null || (Array.isArray(schema.indexes) && completeRows(schema.indexes, nonempty))) ||
      !Number.isInteger(schema.cookie) || !Number.isInteger(schema.userVersion)) return false;

  return Array.isArray(x.fixtures) && x.fixtures.length === oracle.fixtures.length &&
    oracle.fixtures.every((reference, i) => {
      const fixture = x.fixtures[i];
      if (!Array.isArray(fixture?.observed) || fixture.observed.length !== reference.expected.length) {
        return false;
      }
      // Only the observed rows may vary. Never trust an edited answer key.
      return completeRows(fixture.observed, validObservation) &&
        equal({ ...fixture, observed: reference.observed }, reference);
    });
}

// Compare only the closed toy corpus. Matching mocks cannot qualify a capture.
export function compare(left, right) {
  const oracle = inventory("A");
  const pair = [left, right];
  for (const x of pair) {
    if (!x || typeof x !== "object") return "BLOCKED_EVIDENCE";
    if (!equal(x.snapshot, oracle.snapshot)) return "BLOCKED_SNAPSHOT";
    if (x.model !== model) return "BLOCKED_MODEL";
    if (!completeEvidence(x, oracle)) return "BLOCKED_EVIDENCE";
  }
  if (pair.some(x => !equal(x.schema, oracle.schema))) return "LAYOUT_DIFF";
  if (pair.some(x => x.fixtures.some(f => !equal(f.expected, f.observed)))) return "SEMANTIC_DIFF";
  if (pair.some(x => observationKeys.some(key =>
    !equal(x[key], oracle[key])))) return "OBSERVATION_DIFF";
  return left.fcp === right.fcp && left.macOS === right.macOS ? "UNCHANGED" : "LABEL_ONLY";
}

function controls() {
  const baseline = inventory("A");
  function trial(change) {
    const candidate = inventory("B");
    change(candidate);
    return compare(baseline, candidate);
  }
  return {
    recapture: compare(baseline, inventory("A")),
    label: compare(baseline, inventory("B")),
    layout: trial(x => { x.schema.tables = x.schema.tables.filter(sql => !sql.includes("Z_MODELCACHE")); }),
    swap: trial(x => {
      const [a, b] = x.fixtures[1].observed;
      [a.source, b.source] = [b.source, a.source];
    }),
    trim: trial(x => {
      const last = x.fixtures[1].observed.at(-1);
      last.source[1]--;
      last.timeline[1]--;
    }),
    unknownModel: trial(x => { x.model = null; }),
    staleWal: trial(x => { x.snapshot.wal = digest("stale"); }),
  };
}

function compareInput() {
  let pair;
  try {
    pair = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return "BLOCKED_EVIDENCE";
  }
  return Array.isArray(pair) && pair.length === 2 ? compare(...pair) : "BLOCKED_EVIDENCE";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , command, label, ...extra] = process.argv;
  if (!extra.length && command === "inventory" && ["A", "B"].includes(label)) {
    console.log(JSON.stringify(inventory(label), null, 2));
  } else if (!extra.length && command === "diff" && (label === undefined || label === "-")) {
    console.log(JSON.stringify(label === "-" ? compareInput() : controls(), null, 2));
  } else {
    console.error("Usage: inventory.mjs inventory A|B OR inventory.mjs diff [-]");
    process.exitCode = 64;
  }
}
