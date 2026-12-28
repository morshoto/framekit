import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { decide } from "./policy.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = path => hash(readFileSync(path));
const copy = (from, to) => copyFileSync(from, to, constants.COPYFILE_EXCL);
const sidecars = ["-wal", "-shm", "-journal"];
export const faults = ["crash", "disk-full", "interrupted-copy", "concurrent",
  "invalid-relationship", "sibling-drift"];
export const denials = ["alias", "hardlink", "sidecar", "stale", "missing-backup",
  "bad-backup", "open", "uncertain", "unknown-model",
  "late-alias", "late-hardlink", "late-backup", "late-wal", "late-shm", "late-journal"];

function seed(path, fixtureId) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE projects(id TEXT PRIMARY KEY);
      INSERT INTO projects VALUES ('P'),('adjacent'),('unrelated');
      CREATE TABLE clips(project TEXT NOT NULL REFERENCES projects(id),
        occurrenceId TEXT, sourceDigest TEXT, sourceIn INTEGER, sourceOut INTEGER,
        startFrame INTEGER, endFrame INTEGER, marker INTEGER, PRIMARY KEY(project, occurrenceId));`);
    const insert = db.prepare("INSERT INTO clips VALUES (?,?,?,?,?,?,?,NULL)");
    const source = hash("toy-source-S");
    const durations = fixtureId === "micro" ? [24, 24] : [80, 80, 80, 80, 80, 80, 80, 80, 40];
    let offset = 0;
    for (const [i, duration] of durations.entries()) {
      const start = i * (fixtureId === "micro" ? 24 : 96);
      insert.run("P", "o" + (i + 1), source, start, start + duration, offset, offset + duration);
      offset += duration;
    }
    insert.run("adjacent", "o1", source, 0, 24, 0, 24);
    insert.run("unrelated", "o1", hash("other"), 0, 24, 0, 24);
  } finally {
    db.close();
  }
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
        db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("Invalid toy store");
    const query = db.prepare("SELECT * FROM clips WHERE project=? ORDER BY startFrame, occurrenceId");
    const rows = id => query.all(id).map(row => ({ ...row }));
    const siblings = {};
    for (const id of ["adjacent", "unrelated"]) siblings[id] = hash(JSON.stringify(rows(id)));
    return { rows: rows("P"), siblings };
  } finally {
    db.close();
  }
}

// Executed only inside a short-lived child on the harness-created copy.
// The harness exports no path parameter or standalone writer command.
function transaction() {
  const { DatabaseSync } = require("node:sqlite");
  const [path, operation, fault] = process.argv.slice(1);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    if (operation === "marker") {
      db.exec("UPDATE clips SET marker=6 WHERE project='P' AND occurrenceId='o1'");
    } else if (operation === "trim-one-frame") {
      db.exec(`UPDATE clips SET sourceOut=sourceOut-1,endFrame=endFrame-1
        WHERE project='P' AND endFrame=(SELECT max(endFrame) FROM clips WHERE project='P')`);
    } else throw new Error("Unsupported");
    if (fault === "crash") process.kill(process.pid, "SIGKILL");
    if (fault === "disk-full") {
      const pages = db.prepare("PRAGMA page_count").get().page_count;
      db.exec("PRAGMA max_page_count=" + pages);
      db.exec("CREATE TABLE pressure(data BLOB); INSERT INTO pressure VALUES(zeroblob(65536))");
    }
    if (fault === "invalid-relationship") db.exec("UPDATE clips SET project='missing' WHERE project='P'");
    if (fault === "sibling-drift") db.exec("UPDATE clips SET marker=7 WHERE project='adjacent'");
    db.exec("COMMIT");
  } catch (error) {
    process.stdout.write(String(error.errcode));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

function dispatch(path, operation, fault) {
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e",
    "(" + transaction.toString() + ")()", path, operation, fault], { encoding: "utf8", timeout: 10000 });
  if (result.error) throw result.error;
  if (result.signal) return result.signal;
  if (result.status === 0) return null;
  return { 13: "SQLITE_FULL", 787: "SQLITE_CONSTRAINT_FOREIGNKEY" }[result.stdout] ?? "unexpected-error";
}

function prepare(original, backup, clone, fault) {
  if (fault === "alias") symlinkSync(original, clone);
  else if (fault === "hardlink") linkSync(original, clone);
  else if (fault === "interrupted-copy") {
    writeFileSync(clone, readFileSync(original).subarray(0, 128), { flag: "wx" });
  } else copy(original, clone);
  if (fault === "sidecar") writeFileSync(clone + "-wal", "inconsistent");
  if (fault !== "missing-backup") copy(original, backup);
  if (fault === "bad-backup") truncateSync(backup, 16);
}

function preflight(original, backup, clone, operation, fault, baseline) {
  const stats = [original, clone, backup].filter(existsSync).map(path => lstatSync(path));
  return decide({
    build: "toy-A", os: "toy-os", model: fault === "unknown-model" ? "unknown" : "toy-1", operation,
    ownership: ["open", "uncertain"].includes(fault) ? fault : "closed-exclusive",
    alias: stats.some(s => s.isSymbolicLink()),
    independent: stats.every(s => s.isFile() && s.nlink === 1),
    sidecars: [original, clone, backup].some(path => sidecars.some(s => existsSync(path + s)))
      ? "inconsistent" : "absent",
    source: digest(original), baseline: fault === "stale" ? hash("old") : baseline,
    backup: existsSync(backup) ? digest(backup) : null,
  });
}

export function simulate(fixtureId, operation, fault = "none") {
  if (!["micro", "silent-680"].includes(fixtureId) || !["none", ...faults, ...denials].includes(fault)) {
    throw new Error("Unknown toy scenario");
  }
  const root = mkdtempSync(join(tmpdir(), "team-d-"));
  const original = join(root, "source");
  const backup = join(root, "backup");
  const clone = join(root, "trial");
  const restored = join(root, "restored");
  try {
    seed(original, fixtureId);
    const baselineRevision = digest(original);
    const { rows: before, siblings: siblingsBefore } = inspect(original);
    const result = { fixtureId, operation, fault, baselineRevision, siblingsBefore, before,
      attempts: 0, observed: null, status: "denied" };
    prepare(original, backup, clone, fault);
    const check = () => preflight(original, backup, clone, operation, fault, baselineRevision);
    let gate = check();
    if (gate === "simulate" && fault.startsWith("late-")) {
      if (fault === "late-alias" || fault === "late-hardlink") {
        rmSync(clone);
        if (fault === "late-alias") symlinkSync(original, clone);
        else linkSync(original, clone);
      } else if (fault === "late-backup") truncateSync(backup, 16);
      else writeFileSync(clone + "-" + fault.slice(5), "unexpected sidecar");
    }
    if (gate === "simulate" && fault === "concurrent") {
      const other = new DatabaseSync(clone);
      try { other.exec("PRAGMA user_version=2"); } finally { other.close(); }
    }
    if (gate === "simulate") gate = check();
    if (gate !== "simulate") result.failure = gate;
    else {
      const expected = structuredClone(before);
      if (operation === "marker") expected[0].marker = 6;
      else {
        expected.at(-1).sourceOut--;
        expected.at(-1).endFrame--;
      }
      result.expected = expected;
      result.originalBytes = lstatSync(original).size;
      result.copiedBytes = lstatSync(clone).size;
      if (digest(clone) !== baselineRevision) {
        result.failure = result.copiedBytes !== result.originalBytes ? "incomplete-copy" : "changed-copy";
      } else {
        result.attempts++;
        result.failure = dispatch(clone, operation, fault);
        result.hotJournal = existsSync(clone + "-journal");
        if (!result.failure) {
          const observed = inspect(clone);
          result.cloneSiblings = observed.siblings;
          if (!equal(observed.siblings, siblingsBefore)) result.failure = "collateral";
          else if (!equal(observed.rows, expected)) result.failure = "wrong-edit";
          else {
            result.observed = observed.rows;
            result.status = "verified-toy";
          }
        }
      }
      result.cloneDigest = digest(clone);
    }

    for (const suffix of ["", ...sidecars]) rmSync(clone + suffix, { force: true });
    result.discarded = !readdirSync(root).some(name => name.startsWith("trial"));
    result.backup = existsSync(backup) ? digest(backup) : null;
    if (gate === "simulate" && result.failure) {
      if (!result.discarded || result.backup !== baselineRevision) throw new Error("Unsafe recovery");
      copy(backup, restored);
      result.restoredDigest = digest(restored);
      const recovered = inspect(restored);
      if (result.restoredDigest !== baselineRevision || !equal(recovered, { rows: before, siblings: siblingsBefore })) {
        throw new Error("Restore mismatch");
      }
      result.restored = recovered.rows;
      result.status = "restored";
    }
    result.originalAfter = digest(original);
    result.siblingsAfter = inspect(original).siblings;
    if (result.originalAfter !== baselineRevision || !equal(siblingsBefore, result.siblingsAfter)) {
      throw new Error("Original changed");
    }
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
