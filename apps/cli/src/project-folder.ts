import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { compileTimelineIrToFcpxml } from "@framekit/final-cut/fcpxml";
import { FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegStoryboardRenderer, FfmpegTimelineRenderer } from "@framekit/headless-renderer";
import { exportTarget } from "./export-fcpxml.js";
import { createCliHeadlessProjectService } from "./headless-projects.js";

interface Manifest {
  version: 1;
  name: string;
  files: ReturnType<typeof relativeFiles>;
  mode: "copy" | "reference";
  media: { path: string; digest: string }[];
  movieDigest: string;
  storyboardDigest: string;
  xmlDigest: string;
  xmlFolder?: string;
}

function relativeFiles(name: string) {
  if (!name.trim() || name === "." || name === ".." || /[\/\\:\x00-\x1f]/.test(name)) throw new Error("Invalid project filename");
  return {
    movie: name + ".mp4", xml: name + ".fcpxml",
    library: name + ".fcpbundle", storyboard: "Storyboard/Overview.png",
    mediaDirectory: "Media",
  };
}

function paths(folder: string, name: string) {
  const files = relativeFiles(name);
  return {
    folder, movie: join(folder, files.movie), xml: join(folder, files.xml),
    library: join(folder, files.library), storyboard: join(folder, files.storyboard),
    mediaDirectory: join(folder, files.mediaDirectory),
  };
}

async function openRegularFile(path: string) {
  const expected = await lstat(path, { bigint: true });
  if (!expected.isFile()) throw new Error("Expected regular file: " + path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error("File changed during check: " + path);
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function digest(path: string, packaged: boolean) {
  const file = await openRegularFile(path);
  try {
    if (packaged && await realpath(path) !== path) {
      throw new Error("Invalid packaged path");
    }
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

async function readManifest(folder: string): Promise<Manifest> {
  // The selected folder can be an alias. Its fixed package entries must not redirect reads.
  for (const entry of ["Project.json", "Media", "Storyboard"]) {
    const info = await lstat(join(folder, entry)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isSymbolicLink()) throw new Error("Invalid packaged path: " + entry);
  }
  const file = await openRegularFile(join(folder, "Project.json"));
  try {
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function check(folder: string, allowExternalMedia: boolean, expectedManifest?: Manifest) {
  const root = await realpath(folder);
  const data = await readManifest(root);
  if (expectedManifest && !isDeepStrictEqual(data, expectedManifest)) throw new Error("Project summary changed during export");
  if (data.version !== 1 || !["copy", "reference"].includes(data.mode) || !data.media?.length) throw new Error("Invalid project summary");
  if (!isDeepStrictEqual(data.files, relativeFiles(data.name))) throw new Error("Invalid project file layout");
  if (data.mode === "reference" && !allowExternalMedia) {
    throw new Error("Review the external paths in Project.json before checking trusted references with --allow-external-media");
  }
  const files = paths(folder, data.name);
  // XML contains absolute paths. A missing original is a move, even when the copied bytes match.
  const relocated = data.mode === "copy" && data.xmlFolder !== folder
    && (typeof data.xmlFolder !== "string" || !isAbsolute(data.xmlFolder)
      || await realpath(data.xmlFolder).catch(() => undefined) !== root);
  const relink: string[] = [];
  const missingOrChanged: string[] = [];
  for (const { path, digest: expected } of data.media) {
    if (data.mode === "copy" ? dirname(path) !== "Media" || path !== join("Media", basename(path)) : !isAbsolute(path)) {
      throw new Error("Invalid media path");
    }
    const source = resolve(folder, path);
    const matches = await (data.mode === "copy" ? digest(join(root, path), true) : digest(source, false)).catch(() => undefined);
    if (!matches || matches !== expected) missingOrChanged.push(source);
    if (relocated || !matches || matches !== expected) relink.push(source);
  }
  for (const [file, expected] of [
    [files.movie, data.movieDigest], [files.storyboard, data.storyboardDigest], [files.xml, data.xmlDigest],
  ] as const) {
    const actual = await digest(join(root, relative(folder, file)), true).catch(() => undefined);
    if (!actual || actual !== expected) missingOrChanged.push(file);
  }
  const libraryExists = await lstat(files.library).then(stat => stat.isDirectory(), () => false);
  const xmlNeedsRelink = missingOrChanged.includes(files.xml) ? null : relink.length > 0;
  return { ...files, mode: data.mode, libraryExists, valid: !missingOrChanged.length, missingOrChanged, xmlNeedsRelink, relink };
}

export function folderExportTimeline(saved: Parameters<typeof compileTimelineIrToFcpxml>[0]) {
  const timeline = structuredClone(saved);
  const used = new Set(timeline.sequence.occurrences.map(item => item.mediaId));
  const kit = timeline.project.brandKit;
  if (kit?.logo && !used.has(kit.logo.mediaId)) delete kit.logo;
  timeline.resources = timeline.resources.filter(resource => used.has(resource.id));
  return timeline;
}

async function create(project: string, output: string | undefined, copy: boolean) {
  const state = process.env.FRAMEKIT_STATE_DIR ?? join(homedir(), ".framekit");
  const service = createCliHeadlessProjectService({
    directory: join(state, "projects"), protectedStateDirectory: state,
    mediaProbe: new FfmpegMediaMetadataProbe(), renderer: new FfmpegTimelineRenderer(), verifier: new FfmpegRenderVerifier(),
  });
  const timeline = folderExportTimeline((await service.open(project)).timeline);
  const name = timeline.project.name.replace(/[\/\\:\x00-\x1f]/g, "_").trim() || project;
  const folder = resolve(output ?? name);
  const files = paths(folder, name);
  const parent = await realpath(dirname(folder));
  const fromState = relative(await realpath(state), parent);
  if (fromState !== ".." && !fromState.startsWith(".." + sep) || /\.fcpbundle(?:\/|$)/i.test(join(parent, basename(folder)))) {
    throw new Error("Choose a new folder outside Framekit state and Final Cut libraries");
  }
  const { sequence, revision } = timeline;
  const primary = sequence.occurrences.find(item => item.track === 0);
  const video = timeline.resources.find(resource => resource.id === primary?.mediaId)?.metadata?.streams.find(stream => stream.kind === "video");
  const dimensions = { width: video?.width ?? 1920, height: video?.height ?? 1080 };
  await mkdir(folder, { mode: 0o700 });
  await mkdir(files.mediaDirectory);
  await mkdir(dirname(files.storyboard));
  const storyboard = await new FfmpegStoryboardRenderer().render(timeline, dimensions);
  const record = await service.render(project, sequence.id, {
    outputPath: files.movie, format: "mp4", ...dimensions,
    frameRate: { value: sequence.frameDuration.timescale, timescale: sequence.frameDuration.value },
  }, revision);
  const outcome = record.outcome as { verification?: { artifact?: { fileDigest?: unknown } } } | undefined;
  const movieDigest = outcome?.verification?.artifact?.fileDigest;
  if (record.status !== "passed" || typeof movieDigest !== "string" || !/^[a-f0-9]{64}$/.test(movieDigest)) {
    throw new Error("Movie verification failed: " + record.renderId);
  }
  const storyboardBytes = Buffer.from(storyboard.data, "base64");
  await writeFile(files.storyboard, storyboardBytes, { flag: "wx" });

  const media: Manifest["media"] = [];
  for (const resource of timeline.resources) {
    if (!resource.source || resource.sourceKind !== "local-file" || !resource.sourceDigest) throw new Error("Missing registered source: " + resource.id);
    const source = resolve(resource.source);
    const path = copy ? join("Media", (media.length + 1) + "-" + basename(source)) : source;
    if (copy) await copyFile(source, join(folder, path), constants.COPYFILE_EXCL);
    resource.source = resolve(folder, path);
    media.push({ path, digest: resource.sourceDigest });
  }
  const { xml } = compileTimelineIrToFcpxml(timeline, { target: exportTarget(project, sequence.id), sequenceDimensions: dimensions });
  await writeFile(files.xml, xml, { flag: "wx" });
  const manifest: Manifest = {
    version: 1, name, files: relativeFiles(name), mode: copy ? "copy" : "reference", media,
    movieDigest, storyboardDigest: createHash("sha256").update(storyboardBytes).digest("hex"),
    xmlDigest: createHash("sha256").update(xml).digest("hex"), ...(copy && { xmlFolder: folder }),
  };
  await writeFile(join(folder, "Project.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  // Creation already reads the specified project's registered sources. Do not trust a
  // replacement manifest to authorize any other external reads during verification.
  const result = await check(folder, !copy, manifest);
  if (!result.valid) throw new Error("Invalid delivery: " + result.missingOrChanged.join(", "));
  return result;
}

export async function runFolderExport(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    "allow-external-media": { type: "boolean" },
    project: { type: "string" }, output: { type: "string" }, "copy-media": { type: "boolean" }, check: { type: "string" },
  } });
  const allowExternalMedia = values["allow-external-media"] === true;
  if (tokens.length !== Object.keys(values).length || (values.check !== undefined
    ? !values.check.trim() || tokens.length !== (allowExternalMedia ? 2 : 1)
    : allowExternalMedia || !values.project?.trim() || values.output?.trim() === "")) {
    throw new Error("Expected --project ID [--output NEW_FOLDER] [--copy-media] or --check FOLDER [--allow-external-media]");
  }
  const result = values.check ? await check(resolve(values.check), allowExternalMedia) : await create(values.project!, values.output, !!values["copy-media"]);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
