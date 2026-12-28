import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  applyFcpxmlSubsetRevision, extractFcpxmlSubsetManifest, publishFcpxmlReconciliation, reviewFcpxmlReconciliation,
} from "@framekit/final-cut/fcpxml";

const digest = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reconcile-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = join(root, "source.mov");
  await writeFile(media, "original");
  const src = pathToFileURL(media).href;
  const xml = (starts: number[]) => `<fcpxml version="1.11"><resources>
    <format id="f" frameDuration="1/30s" width="1920" height="1080"/>
    <asset id="v" name="Video" start="0s" duration="12s" hasVideo="1" format="f">
    <media-rep kind="original-media" src="${src}"/></asset></resources>
    <library><event uid="event" name="Event"><project uid="A" name="A">
    <sequence format="f" duration="${starts.length}s" tcStart="0s"><spine>
    ${starts.map((s,i) => `<asset-clip ref="v" offset="${i}s" name="same" start="${s}s" duration="1s"/>`).join("")}
    </spine></sequence></project></event></library></fcpxml>`;
  const baseline = xml([1, 5]);
  const external = xml([5, 1]).replaceAll('"v"', '"v2"');
  const request = {
    baseline, external, revision: digest("revision"), sources: [{ url: src, digest: digest("original") }],
    mapping: [{ baseline: 0, external: 1 }, { baseline: 1, external: 0 }],
    rename: { baseline: 0, name: "reviewed" },
    target: { libraryUid: "library", eventUid: "event", projectUid: "B", projectName: "Cut B" },
    outputDirectory: join(root, "publication"),
  };
  return { request, xml, media, root };
}

test("#906 positional rename hits the wrong repeated source, mapped review publishes only the intended cut", async t => {
  const { request } = await fixture(t);
  const naive = applyFcpxmlSubsetRevision(request.external, { edits: [{ kind: "rename-primary-clip", parentOrdinal: 0, name: "wrong" }] });
  assert.equal(naive.afterManifest.primaryClips[0].start, "5s");
  const review = await reviewFcpxmlReconciliation(request);
  assert.equal(review.changes[0].after.start, "1s");
  const approve = async () => ({ digest: review.digest, revision: request.revision });
  await publishFcpxmlReconciliation(request, approve);
  const read = (name: string) => readFile(join(request.outputDirectory, name), "utf8");
  assert.equal(await read("A.fcpxml"), request.baseline);
  assert.equal(await read("external.fcpxml"), request.external);
  const result = extractFcpxmlSubsetManifest(await read("B.fcpxml"));
  assert.deepEqual(result.primaryClips.map(c => c.name), ["same", "reviewed"]);
  assert.deepEqual(JSON.parse(await read("receipt.json")).result, result);
  await assert.rejects(publishFcpxmlReconciliation(structuredClone(request), approve), /EEXIST/);
});

test("rejects positional, incomplete, repeated, inserted, proxy and wrong-target selections", async t => {
  const { request, xml } = await fixture(t);
  for (const change of [
    { mapping: [{ baseline: 0, external: 0 }, { baseline: 1, external: 1 }] },
    { mapping: request.mapping.slice(1) }, { external: xml([1, 1]) }, { external: xml([1, 2, 5]) },
    { external: xml([5, 1]).replace("original-media", "proxy-media") },
    { external: xml([5, 1]).replace('uid="event"', "") },
    { external: xml([5, 1]).replace("<spine>", "<spine><gap/>") },
    { target: { ...request.target, projectUid: "A" } },
  ]) await assert.rejects(reviewFcpxmlReconciliation({ ...request, ...change }));
});

test("trusted approval binds exact bytes, revision, destination and operation", async t => {
  const { request } = await fixture(t);
  const { digest } = await reviewFcpxmlReconciliation(request);
  const approval = { digest, revision: request.revision };
  for (const changed of [
    { external: request.external + "\n" }, { outputDirectory: request.outputDirectory + "-other" },
    { rename: { baseline: 1, name: "wrong" } },
  ]) await assert.rejects(publishFcpxmlReconciliation({ ...request, ...changed }, async () => approval), /APPROVAL/);
  await assert.rejects(publishFcpxmlReconciliation(request, async () => ({ digest, revision: "stale" })), /APPROVAL/);
  await assert.rejects(publishFcpxmlReconciliation(request, async () => undefined), /APPROVAL/);
});

test("rejects source replacement during approval, changed bytes and filesystem aliases", async t => {
  const { request, media, root } = await fixture(t);
  const { digest } = await reviewFcpxmlReconciliation(request);
  await assert.rejects(publishFcpxmlReconciliation(request, async () => {
    await rename(media, join(root, "old"));
    await writeFile(media, "original");
    return { digest, revision: request.revision };
  }), /SOURCE|APPROVAL/);
  await writeFile(media, "changed");
  await assert.rejects(reviewFcpxmlReconciliation(request), /SOURCE/);
  await rm(media);
  await link(join(root, "old"), media);
  await assert.rejects(reviewFcpxmlReconciliation(request), /SOURCE/);
  await rm(media);
  await symlink(join(root, "old"), media);
  await assert.rejects(reviewFcpxmlReconciliation(request));
});

test("a fresh process can verify the review but cannot reuse a claimed destination", async t => {
  const { request } = await fixture(t);
  const { digest } = await reviewFcpxmlReconciliation(request);
  const { execFileSync } = await import("node:child_process");
  const run = () => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { publishFcpxmlReconciliation } from "@framekit/final-cut/fcpxml";
    const {request, approval} = JSON.parse(process.argv[1]);
    await publishFcpxmlReconciliation(request, async () => approval);
  `, JSON.stringify({request, approval: {digest, revision: request.revision}})], {stdio: "pipe"});
  run();
  assert.throws(run, /EEXIST/);
});

test("revocation while preparing leaves an incomplete claim without B or a receipt", async t => {
  const { request } = await fixture(t);
  const { digest } = await reviewFcpxmlReconciliation(request);
  let checks = 0;
  await assert.rejects(publishFcpxmlReconciliation(request,
    async () => ++checks === 1 ? { digest, revision: request.revision } : undefined), /APPROVAL/);
  for (const file of ["B.fcpxml", "receipt.json"]) {
    await assert.rejects(readFile(join(request.outputDirectory, file)), /ENOENT/);
  }
});

test("rational trims preserve title and connected audio through renumbering", async t => {
  const { request } = await fixture(t);
  const effect = '<effect id="e" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>';
  function decorated(xml: string, ref: string) {
    return xml.replace("</resources>", effect + "</resources>").replace('hasVideo="1"', 'hasVideo="1" hasAudio="1"')
      .replace('start="1s" duration="1s"/>', `start="1s" duration="1s">
      <title ref="e" lane="1" offset="3/2s" duration="1/5s"><text><text-style>Opening</text-style></text></title>
      <asset-clip ref="${ref}" lane="-1" offset="3/2s" start="0s" duration="1/5s" audioRole="music">
      <adjust-volume amount="-12dB"/></asset-clip></asset-clip>`);
  }
  request.baseline = decorated(request.baseline, "v");
  request.external = decorated(request.external, "v2").replace('start="1s" duration="1s"', 'start="4/3s" duration="2/3s"')
    .replace('duration="2s"', 'duration="5/3s"').replace("Opening", "Updated").replace("-12dB", "-15dB");
  const review = await reviewFcpxmlReconciliation(request);
  assert.equal(review.result.primaryClips[1].attachedTitles[0].text, "Updated");
  assert.equal(review.result.primaryClips[1].attachedAudio[0].gainDb, -15);
  assert.equal(review.result.primaryClips[1].attachedAudio[0].parentRelativeOffset, "3/2s");
});
