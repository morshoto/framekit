import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const gitId = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z.string().refine((value) => value.trim().length > 0);
const file = z.strictObject({ path: z.string().min(1), sha256 });
const project = z.strictObject({
  name: identity, libraryUid: identity, eventUid: identity, projectUid: identity, sequenceUid: identity,
});
const addition = project.partial({ projectUid: true, sequenceUid: true });
export const inventorySchema = z.strictObject({ complete: z.literal(true), projects: project.array().min(1) });
export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  candidateCommit: gitId,
  candidateTree: gitId,
  sentinelUid: identity,
  expectedAdditions: z.tuple([addition, addition]),
  baseline: z.strictObject({ inventory: file, sentinel: file }),
  approvedHandoffs: z.tuple([file, file]),
  sources: file.array().min(1),
});
export type Project = z.infer<typeof project>;
export type Addition = z.infer<typeof addition>;

export const digest = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");
export const decoder = new TextDecoder("utf-8", { fatal: true });

export class EvidenceDigestMismatch extends Error {}

// Open once so the bytes, hash and file identity come from the same snapshot.
export async function readEvidence(path: string, retainBytes: boolean, copyTo?: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular evidence file");
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    const stream = handle.createReadStream({ autoClose: false });
    async function* hashChunks(input: AsyncIterable<Buffer>) {
      for await (const chunk of input) {
        hash.update(chunk);
        if (retainBytes) chunks.push(chunk);
        yield chunk;
      }
    }
    if (copyTo) {
      await pipeline(stream, hashChunks, createWriteStream(copyTo, { flags: "wx" }));
    } else {
      for await (const _chunk of hashChunks(stream)) {
        // Hash and optionally retain each chunk.
      }
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Evidence changed during the read");
    }
    return {
      bytes: Buffer.concat(chunks),
      sha256: hash.digest("hex"),
      sameFileKey: `${before.dev}:${before.ino}`,
    };
  } finally {
    await handle.close();
  }
}

const reviewedName = "preservation.json";
const postInventory = "post-inventory.json";
const postSentinel = "post-sentinel.fcpxml";
const sessionName = "session.json";
const packName = "pack.json";
const observationName = /^observation-[0-9]+-[^/\\\u0000]+$/u;
const packSchema = z.strictObject({
  schemaVersion: z.literal(1),
  originalDirectory: z.string().refine(isAbsolute),
  reviewedSha256: sha256,
  files: z.record(z.string(), sha256),
});

type Manifest = z.infer<typeof manifestSchema>;
type Payload = { path: string; name: string; sha256?: string };

function payloads(directory: string, manifest: Manifest): Payload[] {
  const pinned = [
    [manifest.baseline.inventory, "baseline-inventory.json"],
    [manifest.baseline.sentinel, "baseline.fcpxml"],
    [manifest.approvedHandoffs[0], "handoff-b.fcpxml"],
    [manifest.approvedHandoffs[1], "handoff-c.fcpxml"],
    ...manifest.sources.map((source, index) => [source, `source-${index + 1}`] as const),
  ] as const;
  const entries = [
    ...pinned.map(([pin, name]) => ({ path: resolve(directory, pin.path), name, sha256: pin.sha256 })),
    ...[reviewedName, postInventory, postSentinel, sessionName].map((name) => ({ path: join(directory, name), name })),
  ];
  if (new Set(entries.map(({ path }) => path)).size !== entries.length) {
    throw new Error("Duplicate evidence path in reviewed session");
  }
  return entries;
}

async function readPinned(path: string, expected: string, retainBytes: boolean) {
  const read = await readEvidence(path, retainBytes);
  if (read.sha256 !== expected) throw new EvidenceDigestMismatch("Evidence digest differs from its recorded SHA-256");
  return read;
}

function readManifest(bytes: Buffer) {
  return manifestSchema.parse(JSON.parse(decoder.decode(bytes)));
}

function validateSessionNotes(bytes: Buffer) {
  z.record(z.string(), z.unknown()).parse(JSON.parse(decoder.decode(bytes)));
}

function packedObservationName(entry: string, index: number) {
  const prefix = `observation-${index + 1}-`;
  const byteLimit = 255;
  if (Buffer.byteLength(prefix + entry) <= byteLimit) return prefix + entry;

  let name = prefix;
  let byteLength = Buffer.byteLength(prefix);
  for (const character of entry) {
    byteLength += Buffer.byteLength(character);
    if (byteLength > byteLimit) break;
    name += character;
  }
  return name;
}

async function listObservations(directory: string): Promise<Payload[]> {
  const observations = join(directory, "observations");
  const stat = await lstat(observations, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("Expected a regular observations directory");
  const entries = (await readdir(observations)).sort();
  return entries.map((entry, index) => {
    const name = packedObservationName(entry, index);
    if (!observationName.test(name)) throw new Error("Unsupported observation filename");
    return { path: join(observations, entry), name };
  });
}

export async function createEvidencePack(sessionDirectory: string, reviewedSha256: string, output: string) {
  const originalDirectory = resolve(sessionDirectory);
  const outputDirectory = resolve(output);
  const reviewed = await readPinned(join(originalDirectory, reviewedName), reviewedSha256, true);
  const manifest = readManifest(reviewed.bytes);
  const entries = [...payloads(originalDirectory, manifest), ...await listObservations(originalDirectory)];

  const notes = await readEvidence(join(originalDirectory, sessionName), true);
  validateSessionNotes(notes.bytes);

  // Reserve an unused directory. Write pack.json last so a partial copy cannot be verified.
  await mkdir(outputDirectory, { mode: 0o700 });
  const files: Record<string, string> = {};
  let baselineFileKey: string | undefined;
  for (const { path, name, sha256: pin } of entries) {
    const read = await readEvidence(path, false, join(outputDirectory, name));
    const expected = name === reviewedName ? reviewedSha256 : name === sessionName ? notes.sha256 : pin;
    if (expected && read.sha256 !== expected) throw new EvidenceDigestMismatch(`Evidence changed: ${name}`);
    if (name === "baseline.fcpxml") baselineFileKey = read.sameFileKey;
    if (name === postSentinel && read.sameFileKey === baselineFileKey) {
      throw new Error("Baseline and post sentinel exports refer to the same file");
    }
    files[name] = read.sha256;
  }
  const bytes = JSON.stringify({ schemaVersion: 1, originalDirectory, reviewedSha256, files }, null, 2) + "\n";
  await writeFile(join(outputDirectory, packName), bytes, { flag: "wx" });
  return digest(bytes);
}

export async function openEvidencePack(directory: string, packSha256: string) {
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected a regular pack directory");
  const header = await readPinned(join(root, packName), packSha256, true);
  const pack = packSchema.parse(JSON.parse(decoder.decode(header.bytes)));
  const names = await readdir(root);
  if (names.some((name) => name !== packName && !Object.hasOwn(pack.files, name))) {
    throw new Error("Unexpected file in pack directory");
  }
  const reviewed = await readPinned(join(root, reviewedName), pack.reviewedSha256, true);
  const entries = payloads(pack.originalDirectory, readManifest(reviewed.bytes));
  const byPath = new Map(entries.map(({ path, name }) => [path, name]));
  const knownNames = new Set(byPath.values());

  for (const { name } of entries) {
    if (!Object.hasOwn(pack.files, name)) throw new Error("Missing payload digest in pack manifest");
  }
  if (pack.files[reviewedName] !== pack.reviewedSha256) throw new EvidenceDigestMismatch("Conflicting reviewed manifest digests");
  for (const [name, sha] of Object.entries(pack.files)) {
    if (knownNames.has(name)) continue;
    if (!observationName.test(name)) throw new Error("Unexpected payload name in pack manifest");
    await readPinned(join(root, name), sha, false);
  }
  const notes = await readPinned(join(root, sessionName), pack.files[sessionName]!, true);
  validateSessionNotes(notes.bytes);

  // Logical paths from the original XML are lookup keys only. All reads use
  // flat, known filenames in the pack and validate the recorded bytes.
  const read = (path: string, retainBytes: boolean) => {
    const name = byPath.get(path);
    const sha = name === undefined ? undefined : pack.files[name];
    if (name === undefined || sha === undefined) throw new Error("Evidence is outside the pack mapping");
    return readPinned(join(root, name), sha, retainBytes);
  };
  return {
    manifest: join(pack.originalDirectory, reviewedName),
    manifestSha256: pack.reviewedSha256,
    postInventory: join(pack.originalDirectory, postInventory),
    postSentinel: join(pack.originalDirectory, postSentinel),
    read,
  };
}
