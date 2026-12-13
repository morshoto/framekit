import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const gitId = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z.string().refine((value) => value.trim().length > 0);
const file = z.strictObject({ path: z.string().min(1), sha256 });
const project = z.strictObject({
  name: identity, libraryUid: identity, eventUid: identity, projectUid: identity, sequenceUid: identity,
});
const addition = project.partial({ projectUid: true, sequenceUid: true });
const inventorySchema = z.strictObject({ complete: z.literal(true), projects: project.array().min(1) });
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  candidateCommit: gitId,
  candidateTree: gitId,
  sentinelUid: identity,
  expectedAdditions: z.tuple([addition, addition]),
  baseline: z.strictObject({ inventory: file, sentinel: file }),
  approvedHandoffs: z.tuple([file, file]),
  sources: file.array().min(1),
});
type Project = z.infer<typeof project>;
type Addition = z.infer<typeof addition>;

type Status = "PASS" | "FAIL" | "UNVERIFIED";
type Check = { status: Status; detail: string };
const check = (status: Status, detail: string): Check => ({ status, detail });

type Options = {
  manifest: string;
  manifestSha256: string;
  postInventory: string;
  postSentinel: string;
};

const digest = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");

// Open once so the bytes and metadata belong to the same file. Source media
// can be large, so hash it in chunks and reject observable changes during read.
async function readEvidence(path: string, retainBytes: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular evidence file");
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      if (retainBytes) chunks.push(chunk);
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
const decoder = new TextDecoder("utf-8", { fatal: true });

function readInventory(bytes: Buffer): Map<string, Project> {
  const { projects } = inventorySchema.parse(JSON.parse(decoder.decode(bytes)));
  const entries = new Map(projects.map((item) => [item.projectUid, item]));
  if (entries.size !== projects.length) throw new Error("Duplicate project identity in inventory");
  const sequenceUids = new Set(projects.map(({ sequenceUid }) => sequenceUid));
  if (sequenceUids.size !== projects.length) throw new Error("Duplicate sequence identity in inventory");
  return entries;
}

function matchesAddition(actual: Project, expected: Addition): boolean {
  return actual.libraryUid === expected.libraryUid && actual.eventUid === expected.eventUid
    && actual.name === expected.name
    && (expected.projectUid === undefined || actual.projectUid === expected.projectUid)
    && (expected.sequenceUid === undefined || actual.sequenceUid === expected.sequenceUid);
}

function compareInventory(before: Map<string, Project>, after: Map<string, Project>, expected: [Addition, Addition]): Check {
  for (const [uid, baseline] of before) {
    const observed = after.get(uid);
    if (!isDeepStrictEqual(observed, baseline)) {
      return check("FAIL", "A pre-existing project was removed, moved, renamed or changed identity");
    }
  }
  const added = [...after.values()].filter(({ projectUid }) => !before.has(projectUid));
  const matches = expected.map((item) => added.filter((observed) => matchesAddition(observed, item)));
  return added.length === 2 && matches[0]?.length === 1 && matches[1]?.length === 1 && matches[0][0] !== matches[1][0]
    ? check("PASS", "All observed baseline identities and exactly two expected additions matched")
    : check("FAIL", "Post inventory differs from the two expected additions");
}

type XmlNode = {
  name: string;
  attributes: Record<string, string>;
  children: (XmlNode | string)[];
};
type ParsedXml = {
  ":@"?: Record<string, string>;
  "#text"?: string;
  [element: string]: ParsedXml[] | Record<string, string> | string | undefined;
};

const parser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: "",
  parseTagValue: false, parseAttributeValue: false, trimValues: false,
  // readXml rejects custom declarations before parsing. Decode built-in XML
  // escapes so inventory names and local source URLs bind to their real values.
  processEntities: true,
});

function canonicalNodes(nodes: ParsedXml[], parent = ""): (XmlNode | string)[] {
  return nodes.flatMap<XmlNode | string>((node) => {
    const name = Object.keys(node).find((key) => key !== ":@");
    if (!name || name === "?xml") return [];
    if (name === "#text") {
      const value = node["#text"] ?? "";
      return value.trim() || parent === "text" || parent === "text-style" ? [value] : [];
    }
    const content = node[name];
    if (!Array.isArray(content) || name.startsWith("?")) throw new Error("Unsupported XML content");
    const attributes = Object.fromEntries(Object.entries(node[":@"] ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    // The modification timestamp is retained in the raw XML and excluded from
    // the comparison of the project's identity and edit semantics.
    if (name === "project") delete attributes.modDate;
    return [{ name, attributes, children: canonicalNodes(content, name) }];
  });
}

function* elements(nodes: (XmlNode | string)[]): Generator<XmlNode> {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    yield node;
    yield* elements(node.children);
  }
}

function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((entry): entry is XmlNode => typeof entry !== "string" && entry.name === name);
}

function sourcePath(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "file:" || parsed.host || parsed.search || parsed.hash) throw new Error("Expected a local source URL");
  return fileURLToPath(parsed);
}

// Compare XML independently of the production adapter so an omitted or
// normalized field in that adapter cannot hide a change.
function readXml(bytes: Buffer) {
  const xml = decoder.decode(bytes).replace(/<!DOCTYPE\s+fcpxml\s*>/g, "");
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error("Invalid or unsupported FCPXML");
  }
  const roots = canonicalNodes(parser.parse(xml) as ParsedXml[]);
  const root = roots[0];
  if (roots.length !== 1 || !root || typeof root === "string" || root.name !== "fcpxml" || !root.attributes.version) {
    throw new Error("Expected one versioned FCPXML document");
  }
  const resources = [...elements(child(root, "resources")?.children ?? [])];
  const nodes = [...elements([root])];
  const assets = nodes.filter(({ name }) => name === "asset");
  const sources = assets.map((asset) => {
    const urls = [asset.attributes.src, ...asset.children
      .filter((entry): entry is XmlNode => typeof entry !== "string" && entry.name === "media-rep"
        && (entry.attributes.kind === "original-media" || entry.attributes.kind === undefined))
      .map((entry) => entry.attributes.src ?? "")].filter((src) => src !== undefined);
    if (!asset.attributes.id || !resources.includes(asset) || urls.length !== 1 || !urls[0]) {
      throw new Error("Incomplete or ambiguous original media binding");
    }
    return sourcePath(urls[0]);
  });
  const ids = nodes.flatMap(({ attributes }) => attributes.id ? [attributes.id] : []);
  const resolved = new Set(ids);
  if (ids.length !== resolved.size || nodes.some(({ attributes }) => attributes.ref && !resolved.has(attributes.ref))) {
    throw new Error("Incomplete or ambiguous XML references");
  }
  return { root, nodes, sources, semanticSha256: digest(JSON.stringify(root)) };
}

function readProjectTimeline(xml: ReturnType<typeof readXml>) {
  const { root, nodes } = xml;
  const library = child(root, "library");
  const event = child(library ?? root, "event");
  const candidate = child(event ?? library ?? root, "project");
  const sequence = child(candidate, "sequence");
  const spine = child(sequence, "spine");
  if (!candidate || !sequence || !spine?.children.some((item) => typeof item !== "string")
    || nodes.filter(({ name }) => name === "project").length !== 1
    || nodes.filter(({ name }) => name === "sequence").length !== 1 || !xml.sources.length) {
    throw new Error("Expected one complete single-project source-backed timeline");
  }
  return { candidate, sequence, event, library };
}

function sentinelMatches(xml: ReturnType<typeof readXml>, expected: Project): boolean {
  const { candidate, sequence, event, library } = readProjectTimeline(xml);
  return candidate.attributes.uid === expected.projectUid
    && candidate.attributes.name === expected.name
    && (sequence.attributes.uid === undefined || sequence.attributes.uid === expected.sequenceUid)
    && (event?.attributes.uid === undefined || event.attributes.uid === expected.eventUid)
    && (library?.attributes.uid === undefined || library.attributes.uid === expected.libraryUid);
}

export async function verifyManualHandoffIntegrity(options: Options) {
  const checks = {
    baseline: check("UNVERIFIED", "Reviewed inputs could not be read or interpreted"),
    inventory: check("UNVERIFIED", "Complete pre/post inventory evidence unavailable"),
    sentinel: check("UNVERIFIED", "Independent pre/post sentinel export unavailable"),
    sources: check("UNVERIFIED", "Complete original source evidence unavailable"),
  };
  const hashes: Record<string, string | string[]> = {};
  let candidate: { commit: string; tree: string } | undefined;
  const report = () => {
    const results = Object.values(checks);
    const status: Status = results.some(({ status }) => status === "FAIL") ? "FAIL"
      : results.every(({ status }) => status === "PASS") ? "PASS" : "UNVERIFIED";
    return { schemaVersion: 1, status, nativeAcceptance: "UNVERIFIED", candidate, checks, hashes };
  };

  let baseline;
  try {
    const reviewed = await readEvidence(options.manifest, true);
    hashes.reviewManifest = reviewed.sha256;
    if (reviewed.sha256 !== options.manifestSha256) {
      checks.baseline = check("FAIL", "Reviewed manifest digest changed");
      return report();
    }
    const manifest = manifestSchema.parse(JSON.parse(decoder.decode(reviewed.bytes)));
    candidate = { commit: manifest.candidateCommit, tree: manifest.candidateTree };
    const directory = dirname(resolve(options.manifest));
    const { inventory, sentinel } = manifest.baseline;
    const pins = [inventory, sentinel, ...manifest.approvedHandoffs] as const;
    const [preInventoryFile, preSentinelFile, firstHandoff, secondHandoff] = await Promise.all(
      pins.map((item) => readEvidence(resolve(directory, item.path), true)),
    );
    if (!preInventoryFile || !preSentinelFile || !firstHandoff || !secondHandoff) return report();
    const inputs = [preInventoryFile, preSentinelFile, firstHandoff, secondHandoff];
    hashes.baselineInventory = preInventoryFile.sha256;
    hashes.baselineSentinel = preSentinelFile.sha256;
    hashes.approvedHandoffs = [firstHandoff.sha256, secondHandoff.sha256];
    if (inputs.some(({ sha256 }, index) => sha256 !== pins[index]?.sha256) || firstHandoff.sha256 === secondHandoff.sha256) {
      checks.baseline = check("FAIL", "A reviewed artifact changed or handoff bytes were duplicated");
      return report();
    }
    const before = readInventory(preInventoryFile.bytes);
    const preXml = readXml(preSentinelFile.bytes);
    const target = before.get(manifest.sentinelUid);
    if (!target || !sentinelMatches(preXml, target)) {
      checks.baseline = check("FAIL", "Baseline FCPXML does not identify the sentinel in the reviewed inventory");
      return report();
    }
    const expected = manifest.expectedAdditions;
    if (expected[0].name === expected[1].name
      || expected.some(({ libraryUid, eventUid }) => libraryUid !== target.libraryUid || eventUid !== target.eventUid)) {
      checks.baseline = check("FAIL", "Expected additions must have distinct names in the sentinel event");
      return report();
    }
    const handoffs = [firstHandoff, secondHandoff].map(({ bytes }) => readXml(bytes));
    if (handoffs.some((xml, index) => readProjectTimeline(xml).candidate.attributes.name !== expected[index]?.name)) {
      checks.baseline = check("FAIL", "An approved handoff project name differs from its expected addition");
      return report();
    }
    const handoffSources = handoffs.flatMap(({ sources }) => sources);
    hashes.baselineSemantics = preXml.semanticSha256;
    checks.baseline = check("PASS", "Reviewed baseline and approved handoff bytes matched");
    baseline = { manifest, directory, before, target, preXml, preSentinelFile, handoffSources };
  } catch {
    return report();
  }

  const { manifest, directory, before, target, preXml, preSentinelFile, handoffSources } = baseline;
  try {
    const post = await readEvidence(options.postInventory, true);
    hashes.postInventory = post.sha256;
    checks.inventory = compareInventory(before, readInventory(post.bytes), manifest.expectedAdditions);
  } catch {
    // An incomplete or unreadable capture remains unverified.
  }
  let postSources: string[] | undefined;
  try {
    const post = await readEvidence(options.postSentinel, true);
    hashes.postSentinel = post.sha256;
    if (post.sameFileKey !== preSentinelFile.sameFileKey) {
      const xml = readXml(post.bytes);
      hashes.postSemantics = xml.semanticSha256;
      const matches = sentinelMatches(xml, target);
      postSources = xml.sources;
      checks.sentinel = matches && xml.semanticSha256 === preXml.semanticSha256
        ? check("PASS", "Sentinel identity and ordered XML semantics matched")
        : check("FAIL", "Sentinel identity or XML semantics changed");
    }
  } catch {
    // A partial, invalid or unreadable export is not a comparable snapshot.
  }
  const sources = new Map(manifest.sources.map((item) => [resolve(directory, item.path), item.sha256]));
  const required = new Set([...preXml.sources, ...handoffSources]);
  if (!required.size || sources.size !== manifest.sources.length || sources.size !== required.size
    || [...required].some((path) => !sources.has(path))) {
    checks.sources = check("FAIL", "Reviewed sources do not cover the exact baseline and approved handoff bindings");
    return report();
  }
  if (postSources && !isDeepStrictEqual(postSources, preXml.sources)) {
    checks.sources = check("FAIL", "Post sentinel source binding changed");
    return report();
  }
  try {
    const observed = await Promise.all([...sources.keys()].map((path) => readEvidence(path, false)));
    hashes.sourceMedia = observed.map(({ sha256 }) => sha256);
    const expected = [...sources.values()];
    if (observed.some(({ sha256 }, index) => sha256 !== expected[index])) {
      checks.sources = check("FAIL", "Original source bytes changed");
    } else if (postSources) {
      checks.sources = check("PASS", "Original source bindings and bytes matched");
    }
  } catch {
    // Unreadable original media cannot establish integrity.
  }
  return report();
}

async function main(args: string[]) {
  const [manifest, manifestSha256, postInventory, postSentinel, ...extra] = args;
  if (!manifest || !sha256.safeParse(manifestSha256).success || !manifestSha256 || !postInventory || !postSentinel || extra.length) {
    console.error("Usage: node --import tsx scripts/manual-handoff-integrity.ts MANIFEST MANIFEST_SHA256 POST_INVENTORY POST_SENTINEL");
    process.exitCode = 2;
    return;
  }
  const report = await verifyManualHandoffIntegrity({ manifest, manifestSha256, postInventory, postSentinel });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "PASS" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
