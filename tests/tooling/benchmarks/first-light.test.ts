import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { observeDestinationFcpxml, compileDestinationFcpxml, validateDestinationFcpxml, compileTimelineIrToFcpxml } from "@framekit/final-cut/fcpxml";
import { compareFirstLightXml, verifyFirstLightSource } from "../../../scripts/benchmarks/first-light.js";

import { firstLight, observation, reference } from "../../../scripts/benchmarks/first-light-destination.js";

const url = observation.media[0].url;

function productXml() {
  return compileTimelineIrToFcpxml(firstLight(), { target: {
    provider: "final-cut", libraryUid: "library", eventUid: "event", eventName: "Morning Ritual",
    projectUid: "project", sequenceUid: "sequence",
  } });
}

test("unchanged First Light compiler output proves only the reference cut", () => {
  const { xml, destination } = productXml();
  assert.deepEqual(compareFirstLightXml(xml, url), {
    scope: "xml-only", clips: 11, frames: 636, projectNameMatchesExactly: destination.projectName === "First Light",
  });
  assert.equal(compareFirstLightXml(xml.replace('start="18s"', 'start="432/24s"'), url).frames, 636);
});

test("First Light distinguishes the approved display name from legacy exports", () => {
  const { xml, destination } = productXml();
  const exact = xml.replace(destination.projectName, "First Light");
  assert.equal(compareFirstLightXml(exact, url).projectNameMatchesExactly, true);
  const legacy = exact.replace("First Light", "First Light (Framekit edit-1-0123456789)");
  assert.equal(compareFirstLightXml(legacy, url).projectNameMatchesExactly, false);
});

test("First Light requires the source to cover the last out-point exactly or beyond", () => {
  const { xml } = productXml();
  const withDuration = (duration: string) => xml.replace(/(<asset [^>]*?)duration="[^"]+"/, `$1duration="${duration}"`);
  assert.equal(compareFirstLightXml(withDuration("7026/24s"), url).frames, 636);
  for (const duration of ["1s", "7025999/24000s", "1/0s", ""]) {
    assert.throws(() => compareFirstLightXml(withDuration(duration), url), /source duration/);
  }
});

for (const [before, after] of [
  ['start="18s"', 'start="32s"'], ['offset="2s"', 'offset="3s"'],
  ['duration="2s"', 'duration="1s"'], ['duration="53/2s"', 'duration="26s"'],
  ['hasAudio="0"', 'hasAudio="1"'], ['width="1920"', 'width="1280"'],
  ['frameDuration="1/24s"', 'frameDuration="1/25s"'], [url, url + ".other"],
  ['<spine>', '<spine><gap duration="1s"/>'], ['</asset-clip>', '<audio ref="a"/></asset-clip>'],
  ['<asset-clip ', '<asset-clip enabled="0" '],
  ['<asset ', '<asset hasAudio="1" '],
  ['start="0s"', 'start="1s"'], ['<sequence ', '<sequence tcStart="1s" '],
  ['</spine>', '<asset-clip ref="extra"/></spine>'],
  ['Morning Ritual', 'Other'], ['First Light', 'Other'],
] as const) {
  test("First Light rejects drift in " + before, () => {
    const { xml } = productXml();
    const changed = xml.replace(before, after);
    assert.notEqual(changed, xml);
    assert.throws(() => compareFirstLightXml(changed, url), /FIRST_LIGHT/);
  });
}

test("First Light rejects missing and substituted source bytes", async () => {
  await assert.rejects(verifyFirstLightSource(import.meta.filename + ".missing"), /ENOENT/);
  await assert.rejects(verifyFirstLightSource(import.meta.filename), /FIRST_LIGHT_SOURCE/);
});

function sender() {
  const { xml, manifest, manifestSha256 } = reference();
  return { bytes: Buffer.from(xml), manifest, approvedManifestSha256: manifestSha256,
    current: { ...observation, revision: manifest.revision, timelineDigest: manifest.timelineDigest,
      controlThroughCreation: true } };
}

test("destination export preserves the approved First Light cut and pins the final bytes", () => {
  const result = reference();
  assert.deepEqual(result, reference());
  assert.deepEqual(compareFirstLightXml(result.xml, url), {
    scope: "xml-only", clips: 11, frames: 636, projectNameMatchesExactly: true,
  });
  assert.equal(result.manifest.xmlSha256, createHash("sha256").update(result.xml).digest("hex"));
  assert.equal(Object.isFrozen(result.manifest.media[0]), true);
  assert.equal(Object.isFrozen(result.manifest.revision), true);
  assert.equal(productXml().xml.includes("import-options"), false);
  const input = sender();
  assert.deepEqual(validateDestinationFcpxml(input), { status: "validated" });
  input.current.controlThroughCreation = false;
  assert.deepEqual(validateDestinationFcpxml(input), { status: "blocked", reason: "destination-control-required" });
});

test("canonical local library paths round-trip XML escaping and URL encoding", () => {
  const destinationUrl = pathToFileURL('/fixtures/日本語/朝 & "coffee" #1 + 50% \'☕\'.fcpbundle').href;
  const result = reference({ ...observation, destinationUrl });
  assert.equal(result.manifest.destinationUrl, destinationUrl);
  assert.match(result.xml, /&amp;/);
  for (const path of [
    "https://host/a.fcpbundle", "file://host/a.fcpbundle", "file://localhost/a.fcpbundle",
    "file:///fixtures/", "file:///fixtures", "file:///fixtures/a.fcpbundle/",
    "file:///fixtures/../a.fcpbundle", "file:///fixtures/%2E%2E/a.fcpbundle",
    "file:///fixtures/%252e%252e/a.fcpbundle", "file:///a%252Fb.fcpbundle", "file:///a%2Fb.fcpbundle",
    "file:///a%5Cb.fcpbundle", "file:///a.fcpbundle?x", "file:///a.fcpbundle#x",
    "file:///a//b.fcpbundle", "file:///a.fcpbundle/b.fcpbundle", "file:///a%00.fcpbundle",
  ]) assert.throws(() => reference({ ...observation, destinationUrl: path }), path);
});

test("even digest-consistent malformed documents fail independent structural validation", () => {
  const input = sender();
  const xml = input.bytes.toString();
  const option = xml.match(/<option .*?\/>/)![0];
  const options = xml.match(/<import-options>.*?<\/import-options>/)![0];
  for (const changed of [
    xml.replace(options, ""), xml.replace(options, options + options),
    xml.replace(option, option + option), xml.replace(option, option + option.replace("Review", "Other")),
    xml.replace("value=", 'value="other" value='), xml.replace("Review", "Other"),
    xml.replace("<library>", '<library location="file:///other.fcpbundle">'),
    xml.replace("</fcpxml>", '<event uid="x" name="rogue"/></fcpxml>'),
    xml.replace("</event>", '<library location="file:///other.fcpbundle"/></event>'),
    xml.replace("</project>", '<media-rep kind="original-media" src="file:///other.mp4"/></project>'),
    xml.replace("1.11", "1.12"), xml.replace("Morning Ritual", "Other"), xml.replace("First Light", "Other"),
    xml.replace(url, url + ".other"), xml.replace("<spine>", "<spine>" + options),
  ]) {
    const bytes = Buffer.from(changed);
    const manifest = { ...input.manifest, xmlSha256: createHash("sha256").update(bytes).digest("hex") };
    const json = JSON.stringify(manifest, (_, item) => item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    const approvedManifestSha256 = createHash("sha256").update(json).digest("hex");
    assert.throws(() => validateDestinationFcpxml({ ...input, bytes, manifest, approvedManifestSha256 }),
      /MISMATCH: (XML$|library location|event or project|version|media URLs)/);
  }
});

test("final sender rejects stale approval, request, bytes, revision, media and destination observations", () => {
  const input = sender();
  const { current, manifest } = input;
  for (const patch of [
    { destinationUrl: "file:///fixtures/Other.fcpbundle" }, { parentIdentity: "different" },
    { canonicalAncestors: false }, { destinationState: "occupied" as const }, { destinationState: "unknown" as const },
    { timelineDigest: "0".repeat(64) }, { revision: { ...current.revision, sequence: 2 } },
    { media: [] }, { media: [{ ...current.media[0], identity: "different" }] },
    { media: [{ ...current.media[0], sha256: "0".repeat(64) }] },
  ]) assert.throws(() => validateDestinationFcpxml({ ...input, current: { ...current, ...patch } }));
  assert.throws(() => validateDestinationFcpxml({ ...input, manifest: { ...manifest, parentIdentity: "changed" } }), /approval/);
  validateDestinationFcpxml(input);
  input.bytes[0] = 0xff;
  assert.throws(() => validateDestinationFcpxml(input), /XML digest/);
});

test("live filesystem observations detect parent swaps, dangling links, occupied leaves and source changes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "destination-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "destination");
  const leaf = join(parent, "Review.fcpbundle");
  const media = join(root, "source.mp4");
  await mkdir(parent);
  await writeFile(media, "one");
  const observe = () => observeDestinationFcpxml(pathToFileURL(leaf).href, [pathToFileURL(media).href]);
  const before = await observe();
  await writeFile(media, "two");
  assert.notEqual((await observe()).media[0].sha256, before.media[0].sha256);
  await rename(parent, parent + "-old");
  await symlink(parent + "-old", parent);
  await assert.rejects(observe);
  await rm(parent);
  await mkdir(parent);
  assert.notEqual((await observe()).parentIdentity, before.parentIdentity);
  await symlink(join(root, "missing"), leaf);
  await assert.rejects(observe);
  await rm(leaf);
  await writeFile(leaf, "alias");
  await assert.rejects(observe);
  await rm(leaf);
  await mkdir(leaf);
  await assert.rejects(observe);
});

test("destination variant rejects unsupported versions, reuse and drift from pinned timeline media", () => {
  const target = { provider: "final-cut", libraryUid: "new", eventUid: "event", eventName: "Morning Ritual",
    projectUid: "project", sequenceUid: "sequence" } as const;
  assert.throws(() => compileDestinationFcpxml(firstLight(), { target, version: "1.10" as "1.11" }, observation), /VERSION/);
  assert.throws(() => compileDestinationFcpxml(firstLight(),
    { target: { ...target, materialization: "reuse-existing" } }, observation), /NEW_DESTINATION/);
  const timeline = firstLight();
  timeline.resources[0].sourceDigest = "sha256:" + "0".repeat(64);
  assert.throws(() => compileDestinationFcpxml(timeline, { target }, observation), /MEDIA_DIGEST/);
});

test("destination XML and approval are identical across host collation locales", () => {
  const fixture = new URL("../../../scripts/benchmarks/first-light-destination.ts", import.meta.url);
  const script = `
    import { firstLight, observation } from ${JSON.stringify(fixture.href)};
    import { compileDestinationFcpxml } from "@framekit/final-cut/fcpxml";
    const timeline = firstLight();
    timeline.resources.push({ ...timeline.resources[0], id: "ä", source: "/media/Second.mp4" });
    const media = [...observation.media, { ...observation.media[0], url: "file:///media/Second.mp4", identity: "second" }];
    const target = { provider: "final-cut", libraryUid: "new", eventUid: "event", eventName: "Morning Ritual",
      projectUid: "project", sequenceUid: "sequence" };
    console.log(JSON.stringify(compileDestinationFcpxml(timeline, { target }, { ...observation, media })));
  `;
  const run = (locale: string) => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } });
  assert.equal(run("en_US.UTF-8"), run("sv_SE.UTF-8"));
});

import { compareTreatments, treatmentBriefs } from "../../../scripts/benchmarks/first-light-three.js";

// Abstract evaluator labels only. No coffee answer key is part of the fixture.
const key = {
  sourceDigest: "a".repeat(64), frames: 7234,
  roles: [{ start: 0, end: 2400, role: "X" }, { start: 2400, end: 4800, role: "Y" }],
  forbidden: [{ start: 2000, end: 2200 }],
  required: { luxury: ["X", "Y"], social: ["Y", "X"], tutorial: ["X", "Y"] },
};
const shot = (start: number, frames: number) => ({ start, end: start + frames });
const cut = (...shots: ReturnType<typeof shot>[]) => ({ sourceDigest: key.sourceDigest, shots });
const controls = {
  luxury: cut(shot(0, 288), shot(2400, 576)),
  social: cut(shot(2400, 144), shot(0, 288)),
  tutorial: cut(shot(0, 720), shot(2400, 576)),
};

test("First Light III separates exact duration, order, emphasis and independent verdicts", () => {
  assert.deepEqual(Object.values(treatmentBriefs).map(b => b.seconds), [[30, 45], [15, 20], [45, 60]]);
  const report = compareTreatments(key, controls);
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.matches, []);
  assert.deepEqual(report.unsupported, ["luxury:action-intervals", "social:action-intervals", "tutorial:action-intervals"]);
  assert.deepEqual(report.measurements.luxury, { frames: 864, runs: 2, signature: [["X", 1, 3], ["Y", 2, 3]] });
  assert.equal(report.creativeAcceptance, "unassessed");
});

test("First Light III measures shot pacing independently of incomplete role signatures", () => {
  const tutorial = cut(shot(4800, 480), shot(100, 200), shot(2400, 400));
  const social = cut(shot(0, 100), shot(100, 101), shot(300, 120), shot(400, 111));
  const report = compareTreatments(key, { ...controls, tutorial, social });
  assert.deepEqual(report.pacing, {
    luxury: { shots: 2, medianFrames: 432 },
    social: { shots: 4, medianFrames: 106 },
    tutorial: { shots: 3, medianFrames: 400 },
  });
  assert.equal(report.measurements.tutorial, undefined);
  assert.equal(report.creativeAcceptance, "unassessed");
  assert.equal(compareTreatments(key, { ...controls, tutorial: cut(shot(-1, 1200)) }).pacing.tutorial, undefined);
});

test("First Light III detects scaled, split and retitled copies even inside timing limits", () => {
  const social = { ...cut(shot(0, 48), shot(48, 96), shot(2400, 288)), title: "New title" };
  const report = compareTreatments(key, { ...controls, social });
  assert.deepEqual(report.matches, [["luxury", "social"]]);
  assert.deepEqual(report.failures, ["social:order"]);
});

test("First Light III fails closed on source drift, timing, exclusion and absent actions", () => {
  for (const [luxury, reason] of [
    [{ ...controls.luxury, sourceDigest: "b".repeat(64) }, "source"],
    [cut(shot(0, 143), shot(2400, 576)), "duration"],
    [cut(shot(1800, 288), shot(2400, 576)), "forbidden"],
    [cut(shot(0, 864)), "missing"],
    [cut(shot(5000, 864)), "unmapped"],
    [cut(shot(7000, 864)), "range"],
    [cut(shot(0, 0), shot(0, 864)), "range"],
  ] as const) {
    assert.ok(compareTreatments(key, { ...controls, luxury }).failures.includes("luxury:" + reason), reason);
  }
  assert.throws(() => compareTreatments({ ...key, roles: [...key.roles, key.roles[0]!] }, controls), /annotation/);
});

test("First Light III requires continuous action evidence, including across split shots", () => {
  const annotated = { ...key, actions: { luxury: [{ start: 100, end: 200 }] } };
  const split = cut(shot(0, 150), shot(150, 138), shot(2400, 576));
  assert.deepEqual(compareTreatments(annotated, { ...controls, luxury: split }).failures, []);
  for (const luxury of [cut(shot(0, 150), shot(151, 138), shot(2400, 576)),
    cut(shot(150, 138), shot(0, 150), shot(2400, 576)), cut(shot(300, 288), shot(2400, 576))]) {
    assert.ok(compareTreatments(annotated, { ...controls, luxury }).failures.includes("luxury:incomplete-action"));
  }
});

test("First Light rejects ambiguous resource references across element types", () => {
  const { xml } = productXml();
  const id = /<asset id="([^"]+)"/.exec(xml)![1];
  assert.throws(() => compareFirstLightXml(xml.replace("</resources>", `<format id="${id}" /></resources>`), url), /resource identity/);
});

test("First Light session evidence binds the foreground target and exact product bytes", async () => {
  const { compareFirstLightSession } = await import("../../../scripts/benchmarks/first-light.js");
  const { xml, destination } = productXml();
  const product = xml.replace(destination.projectName, "First Light");
  const digest = createHash("sha256").update(product).digest("hex");
  const target = { library: "a", event: "event", project: destination.projectUid, sequence: "d" };
  const evidence = { expected: target, active: target, foreground: true, dispatches: 1, duplicates: 0,
    assisted: false, interventions: 0, productDigest: digest, dispatchedDigest: digest };
  const compare = (changes = {}) => compareFirstLightSession(product, product, url, { ...evidence, ...changes });
  assert.deepEqual(compare(), { scope: "handoff-comparison-only", frames: 636, clips: 11 });
  for (const key of Object.keys(target)) {
    assert.throws(() => compare({ active: { ...target, [key]: "prior" } }), /active target/);
    const missing = { ...target, [key]: " " };
    assert.throws(() => compare({ active: missing, expected: missing }), /active target/);
  }
  for (const change of [{ assisted: true }, { duplicates: 1 }, { dispatches: 2 }, { foreground: false },
    { interventions: 1 }, { productDigest: "wrong" }, { dispatchedDigest: "wrong" }]) {
    assert.throws(() => compare(change), /FIRST_LIGHT/);
  }
  assert.throws(() => compareFirstLightSession(product + " ", product, url, evidence), /product/);
  assert.throws(() => compareFirstLightSession(product, product.replace("First Light", "First Light (Framekit edit-1-0123456789)"), url, evidence), /name/);
});

function matrixRun(index: number, destinationUrl = "file:///fixtures/Private-" + index + ".fcpbundle") {
  const { xml, manifest } = reference({ ...observation, destinationUrl });
  const target = { library: "library-" + index, event: "event", project: "project-" + index, sequence: "sequence-" + index };
  const readback = xml.replace(/<event uid="[^"]+"/, `<event uid="${target.event}"`)
    .replace(/<project uid="[^"]+"/, `<project uid="${target.project}"`);
  return {
    session: "private-session-" + index, destinationUrl, product: xml, readback, sourceUrl: url,
    previous: index === 2 ? { ...target, project: "previous", sequence: "previous" } : null,
    fromSource: index === 3, elapsedMs: 500, toolCalls: 7, errors: 0,
    shellCommands: 0, repositoryReads: 0, xmlChanges: 0, externalAutomation: 0,
    expected: target, active: target, foreground: true, dispatches: 1, duplicates: 0,
    assisted: false, interventions: 0, productDigest: manifest.xmlSha256, dispatchedDigest: manifest.xmlSha256,
  };
}

test("First Light matrix leaves blocked preflight unmeasured and redacts observations", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const rows = { empty: matrixRun(1), otherActive: matrixRun(2), rebuild: matrixRun(3) };
  const result = firstLightMatrix(rows);
  assert.equal(result.scope, "handoff-comparison-only");
  assert.deepEqual(result.rows.map(row => row.status), ["compared", "compared", "compared"]);
  assert.doesNotMatch(JSON.stringify(result), /private|fixtures|file:|library-|previous/i);
  assert.deepEqual(firstLightMatrix({ ...rows, rebuild: null }).rows[2], { scenario: "rebuild", status: "unmeasured" });
  assert.equal(firstLightMatrix({ empty: null, otherActive: null, rebuild: null }).rows.every(row => row.status === "unmeasured"), true);
});

test("First Light matrix rejects the same bundle with matching product evidence", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const empty = matrixRun(1);
  const otherActive = matrixRun(2, empty.destinationUrl);
  assert.throws(() => firstLightMatrix({ empty, otherActive, rebuild: null }), /distinct destination/);
});

test("First Light matrix rejects an encoded alias even when both XML digests match", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const empty = matrixRun(1), run = matrixRun(2);
  const destinationUrl = empty.destinationUrl.replace("Private", "%50rivate");
  const product = run.product.replace(run.destinationUrl, destinationUrl);
  const productDigest = createHash("sha256").update(product).digest("hex");
  const otherActive = { ...run, destinationUrl, product, readback: run.readback.replace(run.destinationUrl, destinationUrl), productDigest, dispatchedDigest: productDigest };
  assert.throws(() => firstLightMatrix({ empty, otherActive, rebuild: null }), /distinct destination/);
});

test("First Light matrix rejects a reused library with a distinct bundle and project", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const empty = matrixRun(1), run = matrixRun(2);
  const active = { ...run.active, library: empty.active.library };
  const otherActive = { ...run, active, expected: active };
  assert.throws(() => firstLightMatrix({ empty, otherActive, rebuild: null }), /distinct destination/);
});

test("First Light matrix rejects recycled sessions, destinations and old active projects", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const empty = matrixRun(1), otherActive = matrixRun(2), rebuild = matrixRun(3);
  const compare = (change = {}) => firstLightMatrix({ empty, otherActive: { ...otherActive, ...change }, rebuild });
  for (const change of [
    { session: empty.session }, { session: " " }, { destinationUrl: empty.destinationUrl },
    { destinationUrl: "file:///fixtures/Elsewhere.fcpbundle" }, { previous: null }, { previous: otherActive.active },
    { previous: { ...otherActive.active, sequence: "different" } },
    { dispatches: 2 }, { assisted: true },
    { readback: otherActive.readback.replace('start="18s"', 'start="19s"') },
    { toolCalls: 0 }, { errors: -1 }, { elapsedMs: NaN }, { shellCommands: 1 },
    { repositoryReads: 1 }, { xmlChanges: 1 }, { externalAutomation: 1 },
  ]) assert.throws(() => compare(change), /FIRST_LIGHT/);
  assert.throws(() => firstLightMatrix({ empty: { ...empty, previous: otherActive.active }, otherActive, rebuild }), /baseline/);
  assert.throws(() => firstLightMatrix({ empty, otherActive, rebuild: { ...rebuild, fromSource: false } }), /rebuild/);
});

test("First Light rejects an old export even with identical names and source ranges", async () => {
  const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
  const run = matrixRun(2);
  const compare = (readback: string) => firstLightMatrix({ empty: null, otherActive: { ...run, readback }, rebuild: null });
  const withSequence = run.readback.replace("<sequence ", `<sequence uid="${run.active.sequence}" `);
  assert.equal(compare(withSequence).rows[1]!.status, "compared");
  for (const readback of [
    matrixRun(1).readback,
    run.readback.replace('uid="project-2"', 'uid="previous"'),
    run.readback.replace('uid="event"', 'uid="other-event"'),
    run.readback.replace('uid="project-2"', ''),
    run.readback.replace('uid="event"', ''),
    withSequence.replace('uid="sequence-2"', 'uid="previous"'),
  ]) {
    assert.equal(compareFirstLightXml(readback, url).frames, 636);
    assert.throws(() => compare(readback), /readback target/);
  }
});

for (const field of ["event", "project", "sequence"] as const) {
  test("First Light keeps whitespace significant in the exported " + field + " UID", async () => {
    const { firstLightMatrix } = await import("../../../scripts/benchmarks/first-light.js");
    const run = matrixRun(2);
    const xml = run.readback.replace("<sequence ", `<sequence uid="${run.active.sequence}" `);
    const compare = (readback: string) => firstLightMatrix({ empty: null, otherActive: { ...run, readback }, rebuild: null });
    assert.equal(compare(xml).rows[1]!.status, "compared");
    const uid = run.active[field];
    for (const padded of [" " + uid, uid + " "]) {
      const changed = xml.replace(`uid="${uid}"`, `uid="${padded}"`);
      assert.notEqual(changed, xml);
      assert.throws(() => compare(changed), /readback target/);
    }
  });
}

test("First Light III retains action counts and every unmapped output frame without granting a signature", () => {
  const annotated = { ...key, actions: { tutorial: [shot(20, 100), shot(200, 80), shot(2500, 60), shot(3000, 20)] } };
  const tutorial = cut(shot(0, 80), shot(80, 160), shot(241, 479), shot(2400, 576), shot(4798, 12), shot(4800, 10));
  const report = compareTreatments(annotated, { ...controls, tutorial });
  assert.deepEqual(report.failures, ["tutorial:incomplete-action", "tutorial:unmapped"]);
  assert.equal(report.measurements.tutorial, undefined);
  assert.deepEqual(report.coverage.tutorial, {
    frames: 1317, unmappedFrames: 20, actions: { complete: 2, required: 4 },
  });
  assert.deepEqual(report.coverage.luxury, { frames: 864, unmappedFrames: 0, actions: null });
  assert.equal(report.creativeAcceptance, "unassessed");
});

test("First Light III distinguishes absent actions from interrupted or repeated fragments", () => {
  const annotated = { ...key, actions: { tutorial: [shot(0, 24), shot(30, 24), shot(60, 24), shot(90, 24)] } };
  const tutorial = cut(shot(0, 12), shot(12, 12), shot(30, 12), shot(30, 12), shot(72, 12), shot(60, 12),
    shot(114, 600), shot(4800, 480));
  const report = compareTreatments(annotated, { ...controls, tutorial });
  assert.deepEqual(report.actionGaps.tutorial, { absent: 1, interrupted: 2 });
  assert.deepEqual(report.coverage.tutorial?.actions, { complete: 1, required: 4 });
  assert.equal(report.actionGaps.social, undefined);
  assert.deepEqual(report.failures, ["tutorial:incomplete-action", "tutorial:unmapped"]);
});

test("First Light III withholds coverage for different footage and invalid mappings", () => {
  const report = compareTreatments(key, { ...controls,
    luxury: { ...controls.luxury, sourceDigest: "b".repeat(64) }, social: cut(shot(7200, 360)),
  });
  assert.deepEqual(report.failures, ["luxury:source", "social:range"]);
  assert.deepEqual(Object.keys(report.coverage), ["tutorial"]);
});
