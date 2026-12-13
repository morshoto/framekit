import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { verifyManualHandoffIntegrity } from "../../../scripts/manual-handoff-integrity.js";

const digest = (content: string) => createHash("sha256").update(content).digest("hex");
const identity = (name: string) => ({
  libraryUid: "library", eventUid: "event", projectUid: name, sequenceUid: `sequence-${name}`, name,
});
const a = identity("A"), b = identity("B"), c = identity("C"), existing = identity("Existing");
const inventory = (projects: typeof a[]) => JSON.stringify({ complete: true, projects });
const xml = (src: string, project = a) => `<?xml version="1.0"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.11">
  <resources>
    <format id="r1" frameDuration="1001/30000s" />
    <asset id="r2" uid="source-uid" start="0s" duration="10s">
      <media-rep kind="original-media" src="${src}" />
    </asset>
    <effect id="r3" uid="basic-title" />
    <effect id="r4" uid="cross-dissolve" />
  </resources>
  <library uid="library"><event uid="event"><project uid="${project.projectUid}" name="${project.name}" modDate="baseline">
    <sequence uid="${project.sequenceUid}" format="r1" duration="5s">
      <spine>
        <asset-clip ref="r2" offset="0s" start="1s" duration="3s" enabled="1">
          <title ref="r3" lane="1" offset="1s" duration="1s"><text><text-style>  Sentinel  </text-style></text></title>
          <asset-clip ref="r2" lane="-1" offset="1s" start="2s" duration="1s" audioRole="music"><adjust-volume amount="-12dB" /></asset-clip>
        </asset-clip>
        <transition offset="2s" duration="1s"><filter-video ref="r4" /></transition>
        <asset-clip ref="r2" offset="3s" start="2s" duration="2s" />
      </spine>
    </sequence>
  </project></event></library>
</fcpxml>`;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "framekit-handoff-integrity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const save = async (path: string, content: string) => {
    await writeFile(join(directory, path), content);
    return { path, sha256: digest(content) };
  };
  const source = await save("non-private.mov", "synthetic source");
  const original = xml(pathToFileURL(join(directory, source.path)).href);
  const manifest = {
    schemaVersion: 1,
    candidateCommit: "a".repeat(40),
    candidateTree: "b".repeat(40),
    sentinelUid: a.projectUid,
    expectedAdditions: [b, c],
    baseline: {
      inventory: await save("baseline-inventory.json", inventory([a, existing])),
      sentinel: await save("baseline.fcpxml", original),
    },
    approvedHandoffs: [
      await save("v1.fcpxml", xml(pathToFileURL(join(directory, source.path)).href, b)),
      await save("v2.fcpxml", xml(pathToFileURL(join(directory, source.path)).href, c)),
    ],
    sources: [source],
  };
  const review = await save("review.json", JSON.stringify(manifest));
  const postInventory = join(directory, "post-inventory.json");
  const postSentinel = join(directory, "post.fcpxml");
  await writeFile(postInventory, inventory([c, existing, b, a]));
  await writeFile(postSentinel, original.replace('modDate="baseline"', 'modDate="post"'));
  const options = { manifest: join(directory, review.path), manifestSha256: review.sha256, postInventory, postSentinel };
  return { original, options, save, directory, manifest };
}

test("manual handoff compares exact additions, sentinel semantics and pinned bytes", async (t) => {
  const { original, options } = await fixture(t);
  await writeFile(options.postSentinel, original.replace('modDate="baseline"', 'modDate="post"').replace('uid="A" name="A"', 'name="A" uid="A"').replace(/\n +/g, "\n"));
  const report = await verifyManualHandoffIntegrity(options);
  assert.equal(report.status, "PASS");
  assert.equal(report.nativeAcceptance, "UNVERIFIED");
  assert.equal(report.checks.inventory.status, "PASS");
  assert.equal(report.checks.sentinel.status, "PASS");
  assert.equal(report.checks.sources.status, "PASS");
  assert.equal(report.checks.baseline.status, "PASS");
  assert.doesNotMatch(JSON.stringify(report), /framekit-handoff-integrity-/);
});

test("manual handoff matches escaped project names and original file URLs", async (t) => {
  const { options, save, directory, manifest } = await fixture(t);
  const source = await save("picture&sound.mov", "synthetic source");
  const sourceUrl = pathToFileURL(join(directory, source.path)).href.replaceAll("&", "&amp;");
  const sentinel = { ...a, name: "Picture & Sound" };
  const addition = { ...b, name: "Picture & Sound v1" };
  const before = xml(sourceUrl, { ...sentinel, name: "Picture &amp; Sound" });
  manifest.sources = [source];
  manifest.expectedAdditions = [addition, c];
  manifest.baseline.inventory = await save("baseline-inventory.json", inventory([sentinel, existing]));
  manifest.baseline.sentinel = await save("baseline.fcpxml", before);
  manifest.approvedHandoffs = [
    await save("v1.fcpxml", xml(sourceUrl, { ...addition, name: "Picture &amp; Sound v1" })),
    await save("v2.fcpxml", xml(sourceUrl, c)),
  ];
  const review = await save("review.json", JSON.stringify(manifest));
  await writeFile(options.postInventory, inventory([sentinel, existing, addition, c]));
  await writeFile(options.postSentinel, before);
  const report = await verifyManualHandoffIntegrity({ ...options, manifestSha256: review.sha256 });
  assert.equal(report.status, "PASS");
});

test("manual handoff rejects missing, changed, duplicate and unexpected projects", async (t) => {
  const { options } = await fixture(t);
  for (const projects of [
    [a, b, c], [a, b, c, { ...existing, eventUid: "moved" }],
    [a, b, c, { ...existing, name: "renamed" }], [a, b, c, { ...existing, sequenceUid: "changed" }],
    [a, b, c, { ...existing, name: `${existing.name} ` }],
    [a, b, c, { ...existing, projectUid: `${existing.projectUid} ` }],
    [a, b, c, existing, existing], [a, b, c, existing, identity("unexpected")],
    [a, b, existing], [a, b, { ...c, libraryUid: "wrong" }, existing],
  ]) {
    await writeFile(options.postInventory, inventory(projects));
    const report = await verifyManualHandoffIntegrity(options);
    assert.notEqual(report.checks.inventory.status, "PASS");
    assert.notEqual(report.status, "PASS");
  }
  for (const incomplete of [
    JSON.stringify({ complete: false, projects: [a, b, c, existing] }),
    JSON.stringify({ complete: true, projects: [a, b, c, { projectUid: "Existing" }] }),
    "{}",
  ]) {
    await writeFile(options.postInventory, incomplete);
    assert.equal((await verifyManualHandoffIntegrity(options)).checks.inventory.status, "UNVERIFIED");
  }
});

test("manual handoff rejects duplicate sequence UIDs in the reviewed baseline", async (t) => {
  const { options, manifest, save } = await fixture(t);
  const ambiguousExisting = { ...existing, sequenceUid: a.sequenceUid };
  manifest.baseline.inventory = await save("baseline-inventory.json", inventory([a, ambiguousExisting]));
  const reviewed = await save("review.json", JSON.stringify(manifest));
  await writeFile(options.postInventory, inventory([a, ambiguousExisting, b, c]));

  const report = await verifyManualHandoffIntegrity({ ...options, manifestSha256: reviewed.sha256 });
  assert.equal(report.checks.baseline.status, "UNVERIFIED");
  assert.equal(report.status, "UNVERIFIED");
});

test("manual handoff rejects additions that reuse sequence UIDs without pinned sequence UIDs", async (t) => {
  const { options, manifest, save } = await fixture(t);
  const reviewed = await save("review.json", JSON.stringify({
    ...manifest,
    expectedAdditions: [b, c].map(({ name, libraryUid, eventUid, projectUid }) => ({
      name, libraryUid, eventUid, projectUid,
    })),
  }));

  for (const sequenceUid of [a.sequenceUid, c.sequenceUid]) {
    await t.test(`addition reuses ${sequenceUid}`, async () => {
      await writeFile(options.postInventory, inventory([a, existing, { ...b, sequenceUid }, c]));
      const report = await verifyManualHandoffIntegrity({ ...options, manifestSha256: reviewed.sha256 });
      assert.equal(report.checks.baseline.status, "PASS");
      assert.equal(report.checks.inventory.status, "UNVERIFIED");
      assert.equal(report.status, "UNVERIFIED");
    });
  }
});

test("manual handoff rejects changed sentinel identity, timing, order, title, audio and transitions", async (t) => {
  const { original, options } = await fixture(t);
  const mutations = [
    original.replace('uid="A"', 'uid="wrong"'),
    original.replace('uid="event"', 'uid="wrong"'),
    original.replace('uid="sequence-A"', 'uid="wrong"'),
    original.replace('uid="source-uid"', 'uid="wrong"'),
    original.replace('start="1s"', 'start="1001/1000s"'),
    original.replace('enabled="1"', 'enabled="0"'),
    original.replace("  Sentinel  ", "Sentinel"),
    original.replace("-12dB", "-9dB"),
    original.replace('offset="2s" duration="1s"><filter-video', 'offset="2s" duration="2s"><filter-video'),
    original.replace(/(        <transition[^\n]+\n)(        <asset-clip[^\n]+\n)/, "$2$1"),
  ];
  for (const mutated of mutations) {
    assert.notEqual(mutated, original);
    await writeFile(options.postSentinel, mutated);
    const report = await verifyManualHandoffIntegrity(options);
    assert.equal(report.checks.sentinel.status, "FAIL");
    assert.equal(report.status, "FAIL");
  }
});

test("manual handoff rejects source rebinding even to identical bytes and rehashes media", async (t) => {
  const { original, options, save, directory } = await fixture(t);
  await save("duplicate.mov", "synthetic source");
  await writeFile(options.postSentinel, original.replace("non-private.mov", "duplicate.mov"));
  assert.equal((await verifyManualHandoffIntegrity(options)).checks.sources.status, "FAIL");
  await writeFile(options.postSentinel, original);
  await writeFile(join(directory, "non-private.mov"), "changed source");
  assert.equal((await verifyManualHandoffIntegrity(options)).checks.sources.status, "FAIL");
});

test("manual handoff detects altered reviewed inputs and a missing post capture", async (t) => {
  const { options, save, directory } = await fixture(t);
  const manifest = await readFile(options.manifest, "utf8");
  await writeFile(options.manifest, manifest + "\n");
  assert.equal((await verifyManualHandoffIntegrity(options)).checks.baseline.status, "FAIL");
  await writeFile(options.manifest, manifest);
  for (const name of ["baseline-inventory.json", "baseline.fcpxml", "v1.fcpxml", "v2.fcpxml"]) {
    const bytes = await readFile(join(directory, name), "utf8");
    await save(name, bytes + "\n");
    assert.equal((await verifyManualHandoffIntegrity(options)).checks.baseline.status, "FAIL");
    await save(name, bytes);
  }
  const report = await verifyManualHandoffIntegrity({ ...options, postSentinel: join(directory, "missing.fcpxml") });
  assert.equal(report.checks.sentinel.status, "UNVERIFIED");
  assert.equal(report.status, "UNVERIFIED");
});

test("manual handoff binds both approved input projects to the expected additions", async (t) => {
  const { options, manifest, save, original } = await fixture(t);
  manifest.approvedHandoffs[1] = await save("v2.fcpxml", original.replace('uid="A" name="A"', 'uid="wrong" name="wrong"'));
  const reviewed = await save("review.json", JSON.stringify(manifest));
  const report = await verifyManualHandoffIntegrity({ ...options, manifestSha256: reviewed.sha256 });
  assert.equal(report.checks.baseline.status, "FAIL");
});

test("manual handoff leaves an empty sentinel snapshot unverified", async (t) => {
  const { options, manifest, save, original } = await fixture(t);
  const empty = original.replace(/<spine>[\s\S]*?<\/spine>/, "<spine/>");
  manifest.baseline.sentinel = await save("baseline.fcpxml", empty);
  const reviewed = await save("review.json", JSON.stringify(manifest));
  await writeFile(options.postSentinel, empty);
  const report = await verifyManualHandoffIntegrity({ ...options, manifestSha256: reviewed.sha256 });
  assert.equal(report.checks.sentinel.status, "UNVERIFIED");
  assert.notEqual(report.status, "PASS");
});

test("manual handoff CLI emits a reviewable report and nonzero exit for failed evidence", async (t) => {
  const { options } = await fixture(t);
  const script = fileURLToPath(new URL("../../../scripts/manual-handoff-integrity.ts", import.meta.url));
  const args = ["--import", "tsx", script, options.manifest, options.manifestSha256, options.postInventory, options.postSentinel];
  const execute = promisify(execFile);
  assert.equal(JSON.parse((await execute(process.execPath, args)).stdout).status, "PASS");
  await writeFile(options.postInventory, inventory([a, b, c]));
  await assert.rejects(execute(process.execPath, args), (error: { code: number; stdout: string }) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).checks.inventory.status, "FAIL");
    return true;
  });
});
