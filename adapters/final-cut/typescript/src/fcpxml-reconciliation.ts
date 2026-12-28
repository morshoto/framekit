import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { XMLValidator } from "fast-xml-parser";
import {
  applyFcpxmlSubsetRevision, extractFcpxmlSubsetManifest,
  type FcpxmlSubsetManifest, type FcpxmlSubsetPrimaryClip,
} from "./fcpxml-interchange-subset.js";

export interface FcpxmlReconciliation {
  baseline: string;
  external: string;
  revision: string;
  sources: Array<{ url: string; digest: string }>;
  mapping: Array<{ baseline: number; external: number }>;
  rename: { baseline: number; name: string };
  target: { libraryUid: string; eventUid: string; projectUid: string; projectName: string };
  outputDirectory: string;
}

function snapshot(request: FcpxmlReconciliation) {
  const input = structuredClone(request);
  const pin = (s: string) => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);
  const label = (s: string) => typeof s === "string" && s.trim().length > 0 && !/[\x00-\x1f]/.test(s);
  const { libraryUid, eventUid, projectUid, projectName } = input.target;
  requireMatch([libraryUid, eventUid, projectUid, projectName, input.rename.name].every(label) &&
    pin(input.revision) && Array.isArray(input.sources) && input.sources.length &&
    Array.from(input.sources).every(s => s && typeof s.url === "string" && pin(s.digest)) &&
    Array.isArray(input.mapping) && input.mapping.length &&
    Array.from(input.mapping).every(m => m && Number.isSafeInteger(m.baseline) && Number.isSafeInteger(m.external)) &&
    Number.isSafeInteger(input.rename.baseline), "INVALID_REQUEST");
  return input;
}

function requireMatch(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error("FCPXML_RECONCILIATION_" + reason);
}

function identity(s: BigIntStats) {
  requireMatch(s.isFile() && s.nlink === 1n, "SOURCE_ALIAS");
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
}

// Only open separately pinned originals, never a path discovered in external XML.
async function verifySource(source: FcpxmlReconciliation["sources"][number]) {
  const path = fileURLToPath(source.url);
  requireMatch(pathToFileURL(path).href === source.url && await realpath(path) === path, "SOURCE_ALIAS");
  const key = identity(await lstat(path, { bigint: true }));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireMatch(identity(await file.stat({ bigint: true })) === key, "SOURCE_CHANGED");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    requireMatch("sha256:" + hash.digest("hex") === source.digest, "SOURCE_DIGEST");
    requireMatch(identity(await file.stat({ bigint: true })) === key &&
      identity(await lstat(path, { bigint: true })) === key && await realpath(path) === path, "SOURCE_CHANGED");
    return key;
  } finally {
    await file.close();
  }
}

function inspect(xml: string, input: FcpxmlReconciliation) {
  requireMatch(Buffer.from(xml).toString() === xml && XMLValidator.validate(xml) === true &&
    !/<!ENTITY|<!DOCTYPE(?! fcpxml>)|<library\s+location\s*=/.test(xml) &&
    ["fcpxml", "resources", "library"].every(tag => xml.split(new RegExp("<" + tag + "(?=[\\s>])")).length === 2),
  "XML");
  const m = extractFcpxmlSubsetManifest(xml);
  const ids = [...m.formats, ...m.effects, ...m.sources].map(x => x.id);
  requireMatch(new Set(ids).size === ids.length && m.formats.some(f => f.id === m.sequence.format && f.frameDuration),
    "METADATA");
  requireMatch(m.project.uid && m.project.name && m.event.uid === input.target.eventUid &&
    m.project.uid !== input.target.projectUid && m.project.name !== input.target.projectName, "TARGET");
  for (const clip of m.primaryClips) {
    const source = m.sources.find(s => s.id === clip.ref);
    requireMatch(source?.hasVideo && contains({ ...source, sourceUrl: source.src }, clip), "SOURCE_RANGE");
    for (const audio of clip.attachedAudio) {
      const media = m.sources.find(s => s.id === audio.ref);
      requireMatch(media && contains({ ...media, sourceUrl: media.src }, audio), "SOURCE_RANGE");
    }
  }
  const urls = new Set(input.sources.map(s => s.url));
  requireMatch(urls.size === input.sources.length && m.sources.length === urls.size &&
    m.sources.every(s => s.representationKind === "original-media" && urls.has(s.src)), "SOURCE_BINDING");
  return m;
}

type SourceRange = Pick<FcpxmlSubsetPrimaryClip, "sourceUrl" | "start" | "duration">;

function range(clip: SourceRange) {
  const time = (s: string) => {
    const [n, d = 1n] = s.slice(0, -1).split("/").map(BigInt);
    return { n, d };
  };
  const start = time(clip.start);
  const duration = time(clip.duration);
  return { start, end: { n: start.n * duration.d + duration.n * start.d, d: start.d * duration.d } };
}

// A trim must stay inside exactly one original range. IDs and ordinals are document-local.
function contains(original: SourceRange, edited: SourceRange) {
  if (original.sourceUrl !== edited.sourceUrl) return false;
  const a = range(original);
  const b = range(edited);
  return a.start.n * b.start.d <= b.start.n * a.start.d && a.end.n * b.end.d >= b.end.n * a.end.d;
}

function reconcile(input: FcpxmlReconciliation, a: FcpxmlSubsetManifest, external: FcpxmlSubsetManifest) {
  const { mapping } = input;
  requireMatch(mapping.length === a.primaryClips.length && mapping.length === external.primaryClips.length &&
    new Set(mapping.map(m => m.baseline)).size === mapping.length &&
    new Set(mapping.map(m => m.external)).size === mapping.length, "INCOMPLETE_MAPPING");
  return mapping.map(pair => {
    const before = a.primaryClips[pair.baseline];
    const after = external.primaryClips[pair.external];
    requireMatch(before && after && contains(before, after) &&
      a.primaryClips.filter(c => contains(c, after)).length === 1, "AMBIGUOUS_RANGE");
    requireMatch(before.attachedTitles.length === after.attachedTitles.length &&
      before.attachedAudio.length === after.attachedAudio.length &&
      before.attachedAudio.every((audio, i) => audio.sourceUrl === after.attachedAudio[i].sourceUrl),
    "ATTACHMENT_CONFLICT");
    return { before, after };
  });
}

async function prepare(input: FcpxmlReconciliation) {
  const a = inspect(input.baseline, input);
  const external = inspect(input.external, input);
  for (const source of a.sources) {
    const next = external.sources.find(s => s.src === source.src);
    requireMatch(next && next.hasVideo === source.hasVideo && next.hasAudio === source.hasAudio &&
      next.start === source.start && next.duration === source.duration, "SOURCE_METADATA");
  }
  const changes = reconcile(input, a, external);
  const selected = changes.find(c => c.before.ordinal === input.rename.baseline);
  requireMatch(selected && selected.after.name !== input.rename.name, "SELECTION");
  const parentOrdinal = selected.after.ordinal;
  const { projectName, projectUid } = input.target;
  const { xml, afterManifest } = applyFcpxmlSubsetRevision(input.external, {
    destination: { projectName, projectUid },
    edits: [{ kind: "rename-primary-clip", parentOrdinal, name: input.rename.name }],
  });
  const expected = structuredClone(external);
  expected.project = { name: projectName, uid: projectUid };
  expected.primaryClips[parentOrdinal].name = input.rename.name;
  expected.xmlDigest = afterManifest.xmlDigest;
  requireMatch(isDeepStrictEqual(expected, afterManifest), "UNEXPECTED_CHANGE");
  const directory = input.outputDirectory;
  requireMatch(resolve(directory) === directory && await realpath(dirname(directory)) === dirname(directory), "OUTPUT");
  const identities = [];
  for (const source of input.sources) identities.push(await verifySource(source));
  requireMatch(new Set(identities).size === identities.length, "SOURCE_ALIAS");
  const { revision, sources, mapping, rename, target, outputDirectory } = input;
  const review = {
    schemaVersion: 1, revision, sources, mapping, rename, target, outputDirectory, identities, baseline: a, external, changes, result: afterManifest,
    nativeExecutionAuthorized: false, nativeOccurrenceIdentity: "unverified",
  };
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify(review)).digest("hex");
  return { xml, review: { ...review, digest } };
}

export async function reviewFcpxmlReconciliation(request: FcpxmlReconciliation) {
  return (await prepare(snapshot(request))).review;
}

/** The host supplies current revision and explicit approval from trusted storage outside the edit request. */
export async function publishFcpxmlReconciliation(
  request: FcpxmlReconciliation,
  readApproval: () => Promise<{ digest: string; revision: string } | undefined>,
) {
  const input = snapshot(request);
  const { review, xml } = await prepare(input);
  const verifyApproval = async () => {
    const approval = await readApproval();
    requireMatch(approval?.digest === review.digest && approval.revision === input.revision, "APPROVAL");
  };
  await verifyApproval();
  const directory = input.outputDirectory;
  // Exclusive claim survives interruption. Never resume, replace or clean up an uncertain publication.
  await mkdir(directory, { mode: 0o700 });
  const create = (name: string, bytes: string) =>
    writeFile(join(directory, name), bytes, { flag: "wx", mode: 0o600 });
  await create("A.fcpxml", input.baseline);
  await create("external.fcpxml", input.external);
  await verifyApproval();
  for (const [index, source] of input.sources.entries()) {
    requireMatch(await verifySource(source) === review.identities[index], "SOURCE_CHANGED");
  }
  await create("B.fcpxml", xml);
  const read = (name: string) => readFile(join(directory, name), "utf8");
  requireMatch(await read("A.fcpxml") === input.baseline && await read("external.fcpxml") === input.external &&
    isDeepStrictEqual(extractFcpxmlSubsetManifest(await read("B.fcpxml")), review.result), "READBACK");
  await verifyApproval();
  await create("receipt.json", JSON.stringify(review, null, 2));
  return review;
}
