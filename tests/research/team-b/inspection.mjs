import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  FinalCutSqliteInspectionProvider, FinalCutSqliteWalObservationProvider,
  compareFinalCutSqliteObservations, diffFinalCutSqliteWalObservations,
  normalizeFinalCutSqliteWalObservation,
} from "@framekit/final-cut/experimental";
import { inventory } from "../team-a/inventory.mjs";
import { score, truth } from "./accuracy.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
const files = { database: "", wal: "-wal", shm: "-shm" };
const timestamp = () => "2026-12-28T00:00:00.000Z";
const target = { projectId: "P", sequenceId: "Q" };

function fingerprints(path) {
  return Object.fromEntries(Object.entries(files).map(([name, suffix]) =>
    [name, digest(readFileSync(path + suffix))]));
}

function copySet(from, to) {
  for (const suffix of Object.values(files)) copyFileSync(from + suffix, to + suffix);
}

// Only the private toy builder writes SQL. Keep the writer idle during copies.
function seed(db, tables, rows) {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  for (const sql of tables) db.exec(sql);
  const insert = db.prepare("INSERT INTO ZCOLLECTION (Z_PK,ZTYPE,Z_OPT,ZNAME,ZIDENTIFIER) VALUES (?,?,1,?,?)");
  insert.run(1, "FFMediaEventProject", "private-name", "P");
  insert.run(2, "FFAsset", "S", rows[0].sourceDigest);
  for (const [i, row] of rows.entries()) insert.run(i + 3, "FFAnchoredClip", "same", row.occurrenceId);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.prepare("INSERT INTO ZCOLLECTIONMD (Z_PK,ZCOLLECTION,ZDICTIONARYDATA) VALUES (1,1,?)")
    .run(Buffer.from(JSON.stringify(rows)));
}

// Decode only our own toy JSON in the writer, never the provider projection.
function verifyToyRows(db, expected) {
  const row = db.prepare("SELECT ZDICTIONARYDATA FROM ZCOLLECTIONMD WHERE Z_PK=1").get();
  if (!isDeepStrictEqual(JSON.parse(Buffer.from(row.ZDICTIONARYDATA).toString()), expected.rows)) {
    throw new Error("Toy archive disagrees with independent frame table");
  }
}

function expectedFor(id, operation) {
  const expected = truth(id);
  if (operation === "trim" || operation === "old-copy") {
    expected.duration--;
    expected.sourceRanges.at(-1)[1]--;
    expected.rows.at(-1).timeline[1]--;
  }
  return expected;
}

// These providers expose only coverage hints. A future decoded timeline needs
// an explicit mapping and a fresh audit before its values can be scored.
function measure(expected, observation, mode, reason) {
  if (observation?.canonical || observation?.timeline != null) throw new Error("Unexpected timeline contract");
  const coverage = observation?.coverage ?? {};
  const hints = mode === "cold"
    ? ["projectIdentity", "storylineRelationships", "clipOccurrences", "rationalTiming", "mediaIdentity"]
    : ["target", "storylineRelationships", "occurrences", "timing", "resources"];
  const [project, order, occurrenceIds, timing, missingMedia] = hints;
  const keys = { project, order, occurrenceIds, sourceRanges: timing, offsets: timing, duration: timing, missingMedia };
  // Inventory hints and caller-supplied targets have no resolved values.
  // Stop if the provider ever claims stronger evidence than this audit covers.
  const unresolved = {};
  for (const [key, hint] of Object.entries(keys)) {
    if (observation && hint !== "target" && !["partial", "unknown"].includes(coverage[hint])) {
      throw new Error("Unreviewed provider coverage for " + key);
    }
    unresolved[key] = null;
  }
  const result = score(expected, unresolved);
  for (const [key, field] of Object.entries(result.fields)) {
    const hint = keys[key];
    field.evidence = reason ?? (hint === "target" ? "target supplied by caller" : hint + ":" + coverage[hint]);
  }
  return { ...result, canonical: false, editorFreshness: "unknown", coverage };
}

function rejectionReason({ consistent, current, cold, before, latest, fcp, revision, request, projects }) {
  if (!consistent) return "inconsistent-wal";
  if (!current || !cold.observation) return "incomplete-store";
  if (!isDeepStrictEqual(before, latest)) return "stale-snapshot";
  if (fcp !== request.finalCutVersion) return "unsupported-build";
  if (revision.id !== request.provenance.framekitRevision.id) return "stale-revision";
  return projects === 1 ? null : "ambiguous-project";
}

async function runCase(root, tables, fixture, operation) {
  const writer = join(root, "builder");
  const frozen = join(root, "CurrentVersion.fcpevent");
  const scratch = join(root, "query");
  const db = new DatabaseSync(writer);
  try {
    const rows = structuredClone(fixture.observed);
    seed(db, tables, rows);
    verifyToyRows(db, truth(fixture.id));
    const expected = expectedFor(fixture.id, operation);
    const provenance = {
      target, artifactDigest: digest(JSON.stringify(rows)),
      framekitRevision: { id: "r1", sequence: 1, timestamp: timestamp() },
    };
    // SQLite readers may update SHM. Run the provider's actual query on a
    // fresh copy, while both providers hash the same frozen source files.
    const inspector = new FinalCutSqliteInspectionProvider({
      timestamp,
      executor: async (path, query, timeout) => {
        copySet(path, scratch);
        return execFileSync("sqlite3", ["-readonly", "-batch", "-noheader", scratch, query],
          { timeout, encoding: "utf8", stdio: "pipe" });
      },
    });
    const provider = new FinalCutSqliteWalObservationProvider({ inspectionProvider: inspector, timestamp });
    const request = { databasePath: frozen, target, provenance, finalCutVersion: "toy-A" };
    copySet(writer, frozen);
    const baselineHashes = fingerprints(frozen);
    const baseline = await provider.capture(request);
    if (baseline.status !== "observed" || !isDeepStrictEqual(baselineHashes, fingerprints(frozen))) {
      throw new Error("Baseline unavailable or modified");
    }

    if (operation === "trim" || operation === "old-copy") {
      rows.at(-1).source[1]--;
      rows.at(-1).timeline[1]--;
      db.prepare("UPDATE ZCOLLECTIONMD SET ZDICTIONARYDATA=? WHERE Z_PK=1").run(Buffer.from(JSON.stringify(rows)));
    }
    if (operation === "duplicate") {
      db.exec("INSERT INTO ZCOLLECTION (Z_PK,ZTYPE,Z_OPT,ZNAME,ZIDENTIFIER) VALUES (99,'FFMediaEventProject',1,'private-name','P2')");
    }
    verifyToyRows(db, expected);
    if (operation === "partial") db.exec("DROP TABLE ZCOLLECTIONMD");
    const latest = fingerprints(writer);
    const manifest = operation === "old-copy" ? baselineHashes : latest;
    if (operation !== "old-copy") copySet(writer, frozen);
    if (operation === "wal") truncateSync(frozen + "-wal", 16);
    const fcp = operation === "unsupported" ? "toy-unknown" : "toy-A";
    const revision = operation === "stale" ? { ...provenance.framekitRevision, id: "r0", sequence: 0 }
      : provenance.framekitRevision;
    const before = fingerprints(frozen);
    const consistent = isDeepStrictEqual(before, manifest);
    const cold = consistent ? await inspector.inspect(frozen) : { status: "blocked" };
    const known = consistent ? await provider.capture({
      ...request, finalCutVersion: fcp, provenance: { ...provenance, framekitRevision: revision },
    }) : { status: "blocked" };
    const after = fingerprints(frozen);
    if (!isDeepStrictEqual(before, after)) throw new Error("Frozen evidence changed");

    const current = known.observation;
    const delta = current && diffFinalCutSqliteWalObservations(baseline.observation, current);
    const normalized = current && normalizeFinalCutSqliteWalObservation(current);
    const count = type => cold.observation?.collectionTypes.find(row => row.type === type)?.count;
    const projects = count("FFMediaEventProject");
    const reason = rejectionReason({ consistent, current, cold, before, latest, fcp, revision, request, projects });
    return {
      fixtureId: fixture.id, fps: fixture.fps, operation, fcp, macOS: "toy-os",
      baselineRevision: provenance.framekitRevision.id, suppliedRevision: revision.id,
      artifactDigest: provenance.artifactDigest, baselineHashes, latest, before, after, reason, toyTruthVerified: true,
      expectedRows: expected.rows, observedRows: null,
      digestComparison: cold.observation && compareFinalCutSqliteObservations(
        baseline.observation.database, cold.observation).status,
      cold: { ...measure(expected, cold.observation, "cold", reason), status: cold.status,
        digest: cold.observation?.digest, projects, clips: count("FFAnchoredClip") },
      delta: { ...measure(expected, normalized, "delta", reason),
        status: delta?.status ?? known.status, storage: delta?.storage,
        recommendation: delta?.recommendation, semanticOperation: delta?.coverage.semanticOperation,
        changedMetadata: delta?.metadata.modified.length,
        changedCollections: delta?.collections.modified.length,
        normalized: normalized ?? null },
    };
  } finally {
    db.close();
  }
}

export async function audit() {
  const { schema, fixtures } = inventory("A");
  const cases = [];
  const byBuild = {};
  for (const fixture of fixtures) {
    for (const operation of ["recapture", "trim", "duplicate", "partial", "wal", "stale", "old-copy", "unsupported"]) {
      const root = mkdtempSync(join(tmpdir(), "team-b-"));
      try {
        const sample = await runCase(root, schema.tables, fixture, operation);
        cases.push(sample);
        const group = byBuild[sample.fcp] ??= {};
        for (const mode of ["cold", "delta"]) {
          const totals = group[mode] ??= { exact: 0, mismatch: 0, unknown: 0 };
          for (const key of Object.keys(totals)) totals[key] += sample[mode].counts[key];
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  return { provenance: "simulated stores, observed provider results", matchedExports: null, byBuild, cases };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await audit(), null, 2));
