import assert from "node:assert/strict";
import test from "node:test";
import { audit } from "./inspection.mjs";

const report = await audit();
const unknown = { exact: 0, mismatch: 0, unknown: 7 };

for (const id of ["micro", "silent-680"]) {
  const cases = report.cases.filter(c => c.fixtureId === id);
  const get = op => cases.find(c => c.operation === op);
  test(id + " cold and known revision cannot establish semantic truth", () => {
    const sample = get("recapture");
    assert.equal(sample.cold.status, "partial");
    assert.equal(sample.cold.coverage.projectIdentity, "partial");
    assert.equal(sample.cold.coverage.mediaIdentity, "partial");
    assert.equal(sample.cold.clips, id === "micro" ? 2 : 9);
    assert.equal(sample.delta.status, "unchanged");
    assert.equal(sample.delta.coverage.occurrences, "partial");
    assert.equal(sample.delta.recommendation, "no-change-observed");
    assert.equal(sample.delta.fields.project.observed, null);
    assert.equal(sample.delta.fields.project.expected, "P");
    for (const c of cases) {
      for (const mode of [c.cold, c.delta]) {
        assert.equal(mode.canonical, false);
        assert.equal(mode.editorFreshness, "unknown");
        assert.deepEqual(mode.counts, unknown);
        assert.ok(Object.values(mode.fields).every(f => f.evidence && f.observed === null));
      }
    }
  });

  test(id + " matched baseline detects WAL-only trim without inferring the edit", () => {
    const trim = get("trim");
    assert.equal(trim.digestComparison, "unchanged");
    assert.equal(trim.delta.status, "changed");
    assert.equal(trim.delta.storage.database, "unchanged");
    assert.equal(trim.delta.storage.wal, "changed");
    assert.equal(trim.delta.semanticOperation, "ambiguous");
    assert.equal(trim.delta.recommendation, "canonical-resync-required");
    assert.equal(trim.delta.fields.duration.expected, id === "micro" ? 47 : 679);
    assert.equal(trim.delta.fields.sourceRanges.expected.at(-1)[1], id === "micro" ? 47 : 807);
  });

  for (const [op, reason] of [
    ["duplicate", "ambiguous-project"], ["partial", "incomplete-store"],
    ["wal", "inconsistent-wal"], ["stale", "stale-revision"], ["unsupported", "unsupported-build"],
  ]) test(id + " rejects " + op, () => {
    const sample = get(op);
    assert.equal(sample.reason, reason);
    assert.equal(sample.cold.fields.project.status, "unknown");
    assert.equal(sample.delta.fields.project.status, "unknown");
    if (op === "stale" || op === "unsupported") assert.equal(sample.delta.status, "ambiguous");
    if (op === "partial") assert.equal(sample.cold.status, "unavailable");
    if (op === "wal") assert.equal(sample.delta.status, "blocked");
    if (op === "duplicate") assert.equal(sample.cold.projects, 2);
  });
}

test("all frozen databases and both sidecars survive inspection byte-for-byte", () => {
  assert.equal(report.cases.length, 16);
  for (const c of report.cases) {
    assert.deepEqual(c.after, c.before);
    for (const name of ["database", "wal", "shm"]) assert.match(c.before[name], /^[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(JSON.stringify(report), /\/Users\/|\/tmp\/|\/var\/|CurrentVersion|private-name/);
});

test("totals separate builds, modes and missing matched exports", () => {
  for (const mode of ["cold", "delta"]) {
    assert.deepEqual(report.byBuild["toy-A"][mode], { exact: 0, mismatch: 0, unknown: 98 });
    assert.deepEqual(report.byBuild["toy-unknown"][mode], { exact: 0, mismatch: 0, unknown: 14 });
  }
  assert.equal(report.matchedExports, null);
});

test("an old coherent snapshot can mask a later committed trim", () => {
  const stale = report.cases.filter(c => c.operation === "old-copy");
  assert.equal(stale.length, 2);
  for (const c of stale) {
    assert.equal(c.reason, "stale-snapshot");
    assert.deepEqual(c.before, c.baselineHashes);
    assert.notEqual(c.before.wal, c.latest.wal);
    assert.equal(c.delta.status, "unchanged");
    assert.equal(c.delta.fields.duration.observed, null);
    assert.equal(c.delta.fields.duration.expected, c.fixtureId === "micro" ? 47 : 679);
  }
});

test("independent toy payload checks verify baseline and trim without filling observations", () => {
  for (const c of report.cases) {
    assert.equal(c.toyTruthVerified, true);
    assert.equal(c.observedRows, null);
    assert.equal(c.cold.fields.order.status, "unknown");
    assert.equal(c.delta.fields.sourceRanges.status, "unknown");
    assert.ok(!JSON.stringify(c).includes("undefined"));
    if (c.operation === "trim") {
      assert.equal(c.delta.changedMetadata, 0);
      assert.equal(c.delta.changedCollections, 0);
    }
  }
});

test("Team E receives sanitized provider evidence distinct from the oracle", () => {
  for (const c of report.cases) {
    const evidence = c.delta.normalized;
    if (["partial", "wal"].includes(c.operation)) {
      assert.equal(evidence, null);
      continue;
    }
    assert.equal(evidence.sourceType, "sqlite-wal");
    assert.equal(evidence.trust, "structural");
    assert.equal(evidence.freshness, "storage-observed");
    assert.equal(evidence.observationDigest, c.before.database);
    assert.equal(evidence.provenance.framekitRevision.id, c.suppliedRevision);
    assert.equal(evidence.provenance.artifactDigest, c.artifactDigest);
    assert.equal(evidence.timeline, undefined);
    assert.ok(evidence.unknowns.includes("timeline.editorFreshness"));
    assert.equal(c.cold.digest, c.before.database);
  }
});
