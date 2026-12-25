import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, realpath, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { folderExportTimeline } from "../../apps/cli/src/project-folder.js";
import type { TimelineIr } from "@framekit/runtime";
import { createCliHeadlessProjectService } from "../../apps/cli/src/headless-projects.js";
import { FfmpegMediaMetadataProbe } from "../../adapters/headless/typescript/src/index.js";
import { createMediaFixturePool } from "../support/headless/media-fixtures.js";

const pool = createMediaFixturePool();
test.after(() => pool.dispose());

async function fixture(t: TestContext, customize?: (timeline: TimelineIr, root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "Framekit 旅 ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await pool.copyTo(root);
  const state = join(root, "state");
  const source = join(root, "朝 & light.mp4");
  await rename(join(root, "fixture-red-440hz.mp4"), source);
  await copyFile(source, join(root, "unused-private.mp4"));
  const service = createCliHeadlessProjectService({ directory: join(state, "projects"), mediaProbe: new FfmpegMediaMetadataProbe() });
  const second = { value: "1", timescale: "1" };
  const media = {
    id: "shot", name: "Shot", mediaKind: "video" as const, sourceKind: "local-file" as const, source,
    sourceDigest: createHash("sha256").update(await readFile(source)).digest("hex"),
    metadata: await new FfmpegMediaMetadataProbe().probe(source),
  };
  const timeline: TimelineIr = {
    schemaVersion: 1, project: { id: "morning", name: "First Light" },
    sequence: {
      id: "master", name: "Master", durationTime: second, frameDuration: { value: "1", timescale: "30" },
      occurrences: [{ id: "clip", name: "Shot", startTime: { value: "0", timescale: "1" },
        durationTime: second, track: 0, role: "video", mediaId: media.id }],
      storyElements: [], markers: [], captions: [], titles: [], transitions: [],
    },
    resources: [media, { ...media, id: "unused", source: join(root, "unused-private.mp4") }],
    revision: { id: "rev", sequence: 0, timestamp: "2026-10-29T00:00:00.000Z" },
  };
  await customize?.(timeline, root);
  await service.create(timeline);
  await writeFile(join(state, "reservations.json"), "PRIVATE");
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ["--import", import.meta.resolve("tsx"), join(process.cwd(), "apps/cli/src/main.ts"), "export", "folder", ...args],
    { cwd: root, env: { ...process.env, FRAMEKIT_STATE_DIR: state, TEST_CREDENTIAL: "PRIVATE" } })).stdout);
  return { run, service, source, root, folder: join(root, "First Light") };
}

test("folder defaults reference media and explain broken external links", async t => {
  const { run, source, folder } = await fixture(t);
  const result = await run("--project", "morning");
  const summary = JSON.parse(await readFile(join(folder, "Project.json"), "utf8"));
  const records = join(folder, "..", "state", "projects");
  const render = (await readdir(records)).find(name => name.startsWith("render-") && name.endsWith(".json"));
  assert.ok(render);
  const record = JSON.parse(await readFile(join(records, render), "utf8"));
  assert.equal(summary.movieDigest, record.outcome.verification.artifact.fileDigest);
  assert.equal(summary.storyboardDigest, createHash("sha256").update(await readFile(result.storyboard)).digest("hex"));
  assert.equal(result.folder, folder);
  assert.equal(result.mode, "reference");
  assert.equal(result.library, join(folder, "First Light.fcpbundle"));
  assert.equal(result.libraryExists, false);
  assert.deepEqual(await readdir(join(folder, "Media")), []);
  assert.equal((await readFile(result.movie)).subarray(4, 8).toString(), "ftyp");
  assert.equal((await readFile(result.storyboard)).subarray(1, 4).toString(), "PNG");
  assert.doesNotMatch(await readFile(result.xml, "utf8"), /unused-private/);
  await assert.rejects(run("--check", folder), /--allow-external-media/);
  await assert.rejects(run("--project", "morning", "--allow-external-media"), /Expected/);
  const checkReferences = () => run("--check", folder, "--allow-external-media");
  for (const file of [result.movie, result.storyboard]) {
    const original = await readFile(file);
    await writeFile(file, "");
    const changed = await checkReferences();
    assert.equal(changed.valid, false);
    assert.deepEqual(changed.missingOrChanged, [file]);
    assert.equal(changed.xmlNeedsRelink, false);
    await writeFile(file, original);
  }
  const xml = await readFile(result.xml, "utf8");
  const changedXml = xml.replace(pathToFileURL(source).href.replaceAll("&", "&amp;"), "file:///missing.mp4");
  assert.notEqual(changedXml, xml);
  await writeFile(result.xml, changedXml);
  const changed = await checkReferences();
  assert.equal(changed.valid, false);
  assert.deepEqual(changed.missingOrChanged, [result.xml]);
  assert.equal(changed.xmlNeedsRelink, null);
  await rm(result.xml);
  assert.equal((await checkReferences()).xmlNeedsRelink, null);
  await writeFile(result.xml, xml);
  assert.equal((await checkReferences()).xmlNeedsRelink, false);
  await rm(source);
  const check = await checkReferences();
  assert.deepEqual(check.relink, [source]);
  assert.equal(check.valid, false);
  assert.equal(check.xmlNeedsRelink, true);
});

test("copy mode packages only used media and detects relocation and changed bytes", async t => {
  const { run, root, source, folder } = await fixture(t);
  const result = await run("--project", "morning", "--copy-media", "--output", folder);
  assert.equal(result.mode, "copy");
  assert.deepEqual((await readdir(folder)).sort(), ["First Light.fcpxml", "First Light.mp4", "Media", "Project.json", "Storyboard"]);
  const [file] = await readdir(join(folder, "Media"));
  const copy = join(folder, "Media", file!);
  assert.deepEqual(await readFile(copy), await readFile(source));
  assert.ok((await readFile(result.xml, "utf8")).includes(pathToFileURL(copy).href.replaceAll("&", "&amp;")));
  assert.doesNotMatch(await readFile(join(folder, "Project.json"), "utf8"), /PRIVATE|reservations|unused-private/);
  const summary = JSON.parse(await readFile(join(folder, "Project.json"), "utf8"));
  assert.deepEqual(summary.files, {
    movie: "First Light.mp4", xml: "First Light.fcpxml", library: "First Light.fcpbundle",
    storyboard: "Storyboard/Overview.png", mediaDirectory: "Media",
  });
  for (const entry of ["Media", "Storyboard", "Project.json"]) {
    const original = join(folder, entry);
    const external = join(root, "outside-" + entry);
    await rename(original, external);
    await symlink(external, original);
    await assert.rejects(run("--check", folder), /Invalid packaged path/);
    await rm(original);
    await rename(external, original);
  }
  await rm(source);
  const alias = join(root, "Alias");
  await symlink(folder, alias, "dir");
  const same = await run("--check", alias);
  assert.equal(same.valid, true);
  assert.equal(same.xmlNeedsRelink, false);
  assert.deepEqual(same.relink, []);
  const moved = join(root, "移動");
  await rename(folder, moved);
  const checked = await run("--check", moved);
  assert.equal(checked.valid, true);
  assert.equal(checked.xmlNeedsRelink, true);
  const relocated = join(moved, "Media", file!);
  assert.deepEqual(checked.relink, [relocated]);
  await mkdir(join(moved, "First Light.fcpbundle"));
  assert.equal((await run("--check", moved)).libraryExists, true);
  await writeFile(relocated, "changed");
  assert.equal((await run("--check", moved)).valid, false);
});

test("existing destination and library remain untouched", async t => {
  const { run, folder } = await fixture(t);
  const library = join(folder, "First Light.fcpbundle");
  await mkdir(library, { recursive: true });
  await assert.rejects(run("--project", "morning"), /EEXIST|already exists/);
  assert.deepEqual(await readdir(folder), ["First Light.fcpbundle"]);
});

async function generateResource(root: string, id: string, size: string, image = false) {
  const source = join(root, id + (image ? ".png" : ".mp4"));
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=" + size + ":r=30:d=1",
    ...(image ? ["-frames:v", "1"] : ["-c:v", "libx264"]), "-threads", "1", source,
  ]);
  return { id, source, name: id, sourceKind: "local-file" as const, mediaKind: image ? "image" as const : "video" as const,
    sourceDigest: createHash("sha256").update(await readFile(source)).digest("hex"),
    metadata: await new FfmpegMediaMetadataProbe().probe(source) };
}

for (const placed of [false, true]) {
  test(`copy export preserves the saved brand kit with a ${placed ? "placed" : "registered-only"} logo`, async t => {
    const { run, service } = await fixture(t, async (timeline, root) => {
      const logo = await generateResource(root, "logo", "32x32", true);
      timeline.resources.push(logo);
      const transform = { scaleX: 1, scaleY: 1, positionX: 0, positionY: 0 };
      timeline.project.brandKit = {
        titleStyle: { fontSize: 36, color: "#00ff00" },
        font: { family: "Fixture", style: "Regular", postscriptName: "Fixture-Regular", digest: "a".repeat(64) },
        logo: { mediaId: logo.id, sourceDigest: logo.sourceDigest, transform },
      };
      if (placed) timeline.sequence.occurrences.push({ ...timeline.sequence.occurrences[0]!,
        id: "mark", mediaId: logo.id, track: 1, attachedTo: "clip", transform });
    });
    const before = await service.open("morning");
    const snapshot = folderExportTimeline(before.timeline);
    assert.equal(snapshot.project.brandKit?.logo?.mediaId, placed ? "logo" : undefined);
    assert.equal(snapshot.resources.some(resource => resource.id === "logo"), placed);
    assert.equal(before.timeline.project.brandKit?.logo?.mediaId, "logo");
    if (placed) {
      // Storyboards cannot yet represent overlays. Do not discard a placed logo to bypass that gate.
      await assert.rejects(run("--project", "morning", "--copy-media"), /HEADLESS_STORYBOARD_UNSUPPORTED/);
      return;
    }
    const result = await run("--project", "morning", "--copy-media");
    assert.equal(result.valid, true);
    assert.equal((await readdir(result.mediaDirectory)).some(name => name.endsWith("logo.png")), placed);
    assert.equal((await readFile(result.xml, "utf8")).includes("logo.png"), placed);
    assert.deepEqual((await service.open("morning")).timeline, before.timeline);
  });
}

test("folder movie and sequence share the first primary shot dimensions despite resource ordering", async t => {
  const { run } = await fixture(t, async (timeline, root) => {
    timeline.resources = [await generateResource(root, "z", "1920x1080"), await generateResource(root, "a", "1280x720")];
    const first = timeline.sequence.occurrences[0]!;
    first.mediaId = "z";
    timeline.sequence.occurrences.push({ ...first, id: "second", mediaId: "a", startTime: first.durationTime });
    timeline.sequence.durationTime = { value: "2", timescale: "1" };
  });
  const result = await run("--project", "morning");
  const movie = await new FfmpegMediaMetadataProbe().probe(result.movie);
  const video = movie.streams.find(stream => stream.kind === "video");
  assert.ok(video);
  assert.deepEqual([video.width, video.height], [1920, 1080]);
  const xml = await readFile(result.xml, "utf8");
  const format = /<sequence format="([^"]+)"/.exec(xml)?.[1];
  assert.ok(format);
  assert.match(xml, new RegExp(`<format id="${format}"[^>]*width="${video.width}" height="${video.height}"`));
  assert.match(xml, /<format id="format-[^"]+"[^>]*width="1280" height="720"/);
});
