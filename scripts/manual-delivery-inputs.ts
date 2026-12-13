import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { FileInterchangeRevisionStore, verifyLocalMediaSource } from "@framekit/runtime";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const version = z.string().min(1);
const pinnedFile = z.strictObject({ path: z.string().min(1), sha256 });
const revision = z.strictObject({
  id: z.string().regex(/^ir:[a-f0-9]{64}$/),
  sequence: z.number().int().nonnegative(),
  timestamp: z.iso.datetime(),
});

const pinsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  candidate: z.strictObject({ commit, version, package: pinnedFile }),
  approval: z.strictObject({ briefDigest: sha256 }),
  revision,
  evidenceSummary: pinnedFile,
  independentReference: pinnedFile,
  video: pinnedFile,
  fcpxml: pinnedFile,
  sources: z.array(pinnedFile.extend({ id: z.string().trim().min(1) })).min(1),
}).refine(({ sources }) => new Set(sources.map(({ id }) => id)).size === sources.length,
  { path: ["sources"], message: "Source IDs must be unique" });

const candidateSummary = z.object({
  package: z.object({ schemaVersion: z.literal(1), commit, version }),
  briefDigest: sha256,
  revision,
  videoSha256: sha256,
  xmlSha256: sha256,
  evidenceStatus: z.literal("observed"),
});

type PinnedFile = z.infer<typeof pinnedFile>;

function verifyFile(root: string, label: string, pin: PinnedFile, readJson: true): Promise<string>;
function verifyFile(root: string, label: string, pin: PinnedFile): Promise<undefined>;
async function verifyFile(root: string, label: string, pin: PinnedFile, readJson?: true) {
  let digest: string;
  let contents: string | undefined;
  try {
    const file = await open(resolve(root, pin.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("Expected a regular file");
      const hash = createHash("sha256");
      if (readJson) {
        const bytes = await file.readFile();
        hash.update(bytes);
        contents = bytes.toString("utf8");
      } else {
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      }
      digest = hash.digest("hex");
    } finally {
      await file.close();
    }
  } catch (cause) {
    throw new Error(`DELIVERY_INPUT_UNAVAILABLE: ${label}`, { cause });
  }
  if (digest !== pin.sha256) throw new Error(`DELIVERY_INPUT_DIGEST_MISMATCH: ${label}`);
  return contents;
}

function parseJson(contents: string, errorCode: string): unknown {
  try {
    return JSON.parse(contents);
  } catch (cause) {
    throw new Error(`${errorCode}: invalid JSON`, { cause });
  }
}

/** Recheck the v0.3.0 evidence against independently reviewed pins. Reads files only. */
export async function verifyDeliveryInputs(pinsPath: string) {
  const path = resolve(pinsPath);
  const pinsBytes = await readFile(path);
  const parsed = pinsSchema.safeParse(parseJson(pinsBytes.toString("utf8"), "DELIVERY_INPUT_PINS_INVALID"));
  if (!parsed.success) throw new Error(`DELIVERY_INPUT_PINS_INVALID: ${z.prettifyError(parsed.error)}`);

  const root = dirname(path);
  const pins = parsed.data;
  const contents = await verifyFile(root, "evidence summary", pins.evidenceSummary, true);
  const evidence = candidateSummary.safeParse(parseJson(contents, "DELIVERY_INPUT_LINEAGE_MISMATCH"));
  if (!evidence.success) throw new Error(`DELIVERY_INPUT_LINEAGE_MISMATCH: ${z.prettifyError(evidence.error)}`);

  const observed = evidence.data;
  const matches: [string, boolean][] = [
    ["candidate", observed.package.commit === pins.candidate.commit && observed.package.version === pins.candidate.version],
    ["accepted brief", observed.briefDigest === pins.approval.briefDigest],
    ["revision", observed.revision.id === pins.revision.id && observed.revision.sequence === pins.revision.sequence
      && observed.revision.timestamp === pins.revision.timestamp],
    ["video", observed.videoSha256 === pins.video.sha256],
    ["FCPXML", observed.xmlSha256 === pins.fcpxml.sha256],
  ];
  const mismatch = matches.find(([, equal]) => !equal);
  if (mismatch) throw new Error(`DELIVERY_INPUT_LINEAGE_MISMATCH: ${mismatch[0]}`);

  await verifyFile(root, "candidate package", pins.candidate.package);
  await verifyFile(root, "independent reference", pins.independentReference);
  await verifyFile(root, "video", pins.video);
  await verifyFile(root, "FCPXML", pins.fcpxml);
  for (const source of pins.sources) await verifyFile(root, `source ${source.id}`, source);

  return {
    offlineInputs: "PASS" as const,
    nativeAcceptance: "BLOCKED" as const,
    pinsSha256: createHash("sha256").update(pinsBytes).digest("hex"),
    candidate: { commit: pins.candidate.commit, version: pins.candidate.version, packageSha256: pins.candidate.package.sha256 },
    briefDigest: pins.approval.briefDigest,
    revision: pins.revision,
    evidenceSummarySha256: pins.evidenceSummary.sha256,
    referenceSha256: pins.independentReference.sha256,
    videoSha256: pins.video.sha256,
    fcpxmlSha256: pins.fcpxml.sha256,
    sourceSha256: Object.fromEntries(pins.sources.map(({ id, sha256 }) => [id, sha256])),
  };
}

export interface VerifyVersionedDeliveryOptions {
  requireMultiCut?: boolean;
  referencePath?: string;
}

const rationalTimeSchema = z.strictObject({
  value: z.string().regex(/^-?\d+$/),
  timescale: z.string().regex(/^[1-9]\d*$/),
});

const deliveryReferenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  primaryCuts: z.array(z.strictObject({
    sourceDigest: sha256,
    timelineStart: rationalTimeSchema,
    timelineDuration: rationalTimeSchema,
    sourceStart: rationalTimeSchema,
    sourceDuration: rationalTimeSchema,
  })).min(1),
  titles: z.array(z.strictObject({
    text: z.string().min(1),
    timelineStart: rationalTimeSchema,
    timelineDuration: rationalTimeSchema,
  })),
  music: z.array(z.strictObject({
    sourceDigest: sha256,
    timelineStart: rationalTimeSchema,
    timelineDuration: rationalTimeSchema,
    sourceStart: rationalTimeSchema,
    sourceDuration: rationalTimeSchema,
  })),
});

type RationalTimeLike = { value: string; timescale: string };

function compareRationalTime(left: RationalTimeLike, right: RationalTimeLike): number {
  const diff = BigInt(left.value) * BigInt(right.timescale) - BigInt(right.value) * BigInt(left.timescale);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function sameRationalTime(left: RationalTimeLike | undefined, right: RationalTimeLike): boolean {
  return left !== undefined && compareRationalTime(left, right) === 0;
}

async function readRegularFileBytes(filePath: string, errorCode: string, label: string): Promise<Buffer> {
  try {
    const file = await open(resolve(filePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("Expected a regular file");
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (cause) {
    throw new Error(`${errorCode}: ${label}`, { cause });
  }
}

async function compareManifestAgainstReference(
  referencePath: string,
  orderedPrimaryCuts: Array<{
    sourceDigest: string | undefined;
    timelineRange: { startTime: RationalTimeLike; durationTime: RationalTimeLike };
    sourceRange?: { startTime: RationalTimeLike; durationTime: RationalTimeLike };
  }>,
  orderedTitles: Array<{
    titleText?: string;
    timelineRange: { startTime: RationalTimeLike; durationTime: RationalTimeLike };
  }>,
  orderedMusic: Array<{
    sourceDigest: string | undefined;
    timelineRange: { startTime: RationalTimeLike; durationTime: RationalTimeLike };
    sourceRange?: { startTime: RationalTimeLike; durationTime: RationalTimeLike };
  }>,
) {
  const bytes = await readRegularFileBytes(referencePath, "DELIVERY_REFERENCE_UNAVAILABLE", "independent reference");
  const parsed = deliveryReferenceSchema.safeParse(parseJson(bytes.toString("utf8"), "DELIVERY_REFERENCE_INVALID"));
  if (!parsed.success) throw new Error(`DELIVERY_REFERENCE_INVALID: ${z.prettifyError(parsed.error)}`);
  const reference = parsed.data;

  if (orderedPrimaryCuts.length !== reference.primaryCuts.length) {
    throw new Error(
      `DELIVERY_REFERENCE_MISMATCH: primary cut count (${orderedPrimaryCuts.length} !== ${reference.primaryCuts.length})`,
    );
  }
  for (let i = 0; i < reference.primaryCuts.length; i++) {
    const expected = reference.primaryCuts[i]!;
    const actual = orderedPrimaryCuts[i]!;
    if (actual.sourceDigest !== expected.sourceDigest
      || !sameRationalTime(actual.timelineRange.startTime, expected.timelineStart)
      || !sameRationalTime(actual.timelineRange.durationTime, expected.timelineDuration)
      || !sameRationalTime(actual.sourceRange?.startTime, expected.sourceStart)
      || !sameRationalTime(actual.sourceRange?.durationTime, expected.sourceDuration)) {
      throw new Error(`DELIVERY_REFERENCE_MISMATCH: primary cut ${i}`);
    }
  }

  const expectedTitles = [...reference.titles].sort((left, right) =>
    compareRationalTime(left.timelineStart, right.timelineStart) || left.text.localeCompare(right.text));
  if (orderedTitles.length !== expectedTitles.length) {
    throw new Error(`DELIVERY_REFERENCE_MISMATCH: title count (${orderedTitles.length} !== ${expectedTitles.length})`);
  }
  for (let i = 0; i < expectedTitles.length; i++) {
    const expected = expectedTitles[i]!;
    const actual = orderedTitles[i]!;
    if (actual.titleText !== expected.text
      || !sameRationalTime(actual.timelineRange.startTime, expected.timelineStart)
      || !sameRationalTime(actual.timelineRange.durationTime, expected.timelineDuration)) {
      throw new Error(`DELIVERY_REFERENCE_MISMATCH: title ${i}`);
    }
  }

  const expectedMusic = [...reference.music].sort((left, right) =>
    compareRationalTime(left.timelineStart, right.timelineStart) || left.sourceDigest.localeCompare(right.sourceDigest));
  if (orderedMusic.length !== expectedMusic.length) {
    throw new Error(`DELIVERY_REFERENCE_MISMATCH: music count (${orderedMusic.length} !== ${expectedMusic.length})`);
  }
  for (let i = 0; i < expectedMusic.length; i++) {
    const expected = expectedMusic[i]!;
    const actual = orderedMusic[i]!;
    if (actual.sourceDigest !== expected.sourceDigest
      || !sameRationalTime(actual.timelineRange.startTime, expected.timelineStart)
      || !sameRationalTime(actual.timelineRange.durationTime, expected.timelineDuration)
      || !sameRationalTime(actual.sourceRange?.startTime, expected.sourceStart)
      || !sameRationalTime(actual.sourceRange?.durationTime, expected.sourceDuration)) {
      throw new Error(`DELIVERY_REFERENCE_MISMATCH: music ${i}`);
    }
  }

  return {
    referenceComparison: "PASS" as const,
    referenceSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Verify one immutable delivery revision and its published XML and local sources. */
export async function verifyVersionedDelivery(
  storePath: string,
  revisionId: string,
  expectedEnvelopeDigest: string,
  options: VerifyVersionedDeliveryOptions = {},
) {
  const { envelope } = await new FileInterchangeRevisionStore(resolve(storePath)).read(revisionId, {
    verifyPublishedOutput: true,
  });
  if (envelope.envelopeDigest !== expectedEnvelopeDigest) {
    throw new Error("DELIVERY_REVISION_DIGEST_MISMATCH: selected envelope differs from the reviewed pin");
  }
  const { explicitApproval, acceptedBrief, boundary } = envelope.approval;
  const { manifest, artifact } = envelope;
  if (envelope.kind !== "framekit-artifact" || explicitApproval?.kind !== "manual-delivery"
    || !artifact.publishedPath || !acceptedBrief || boundary.projectIdentity !== "store-verified"
    || boundary.briefApproval !== "store-verified" || boundary.sourceBytes !== "verified-local-bytes") {
    throw new Error("DELIVERY_REVISION_NOT_APPROVED: expected a published Framekit artifact with manual delivery approval");
  }
  if (!manifest.supportedFeatures.includes("versioned-destination")
    || !manifest.supportedFeatures.includes("source-ranges")) {
    throw new Error("DELIVERY_REVISION_UNSUPPORTED: expected a versioned destination and exact source ranges");
  }
  const nativeTitleChecks = new Set([
    "native-title-font-availability-unverified",
    "native-title-position-unverified",
    "title-position-roundtrip-unverified",
  ]);
  if (manifest.unsupportedFeatures.length || manifest.degradedFeatures.some((feature) => !nativeTitleChecks.has(feature))
    || !manifest.originalSources.length
    || manifest.originalSources.some(({ verification }) => verification.status !== "verified-local-bytes")) {
    throw new Error("DELIVERY_REVISION_UNSUPPORTED: unresolved feature or source evidence");
  }
  for (const { identity } of manifest.originalSources) await verifyLocalMediaSource(identity);

  const sourceDigests = Object.fromEntries(
    manifest.originalSources.map(({ identity }) => [identity.mediaId, identity.sourceDigest]),
  );
  const orderedPrimaryCuts = manifest.occurrences
    .filter((occ) => occ.role === "video" && (occ.lane === undefined || occ.lane === 0))
    .sort((left, right) => compareRationalTime(left.timelineRange.startTime, right.timelineRange.startTime))
    .map((occ) => ({
      occurrenceId: occ.occurrenceId,
      mediaId: occ.originalSourceMediaId,
      sourceDigest: occ.originalSourceMediaId ? sourceDigests[occ.originalSourceMediaId] : undefined,
      timelineRange: occ.timelineRange,
      sourceRange: occ.sourceRange,
    }));
  const orderedTitles = manifest.occurrences
    .filter((occ) => occ.role === "title")
    .sort((left, right) =>
      compareRationalTime(left.timelineRange.startTime, right.timelineRange.startTime)
      || (left.titleText ?? "").localeCompare(right.titleText ?? ""));
  const orderedMusic = manifest.occurrences
    .filter((occ) => occ.role === "music")
    .map((occ) => ({
      sourceDigest: occ.originalSourceMediaId ? sourceDigests[occ.originalSourceMediaId] : undefined,
      timelineRange: occ.timelineRange,
      sourceRange: occ.sourceRange,
    }))
    .sort((left, right) =>
      compareRationalTime(left.timelineRange.startTime, right.timelineRange.startTime)
      || (left.sourceDigest ?? "").localeCompare(right.sourceDigest ?? ""));
  const titleCount = orderedTitles.length;
  const musicCount = orderedMusic.length;
  const multiCutCoverage = orderedPrimaryCuts.length >= 2 && titleCount >= 1 && musicCount >= 1
    ? ("PASS" as const)
    : orderedPrimaryCuts.length < 2
      ? ("UNVERIFIED_SINGLE_CUT" as const)
      : ("UNVERIFIED_INCOMPLETE_ELEMENTS" as const);
  if (options.requireMultiCut && multiCutCoverage !== "PASS") {
    throw new Error(
      `DELIVERY_REVISION_MULTI_CUT_REQUIRED: expected >=2 primary video cuts, >=1 basic title, and >=1 music occurrence (found cuts=${orderedPrimaryCuts.length}, titles=${titleCount}, music=${musicCount})`,
    );
  }
  const referenceCheck = options.referencePath
    ? await compareManifestAgainstReference(options.referencePath, orderedPrimaryCuts, orderedTitles, orderedMusic)
    : undefined;

  return {
    offlineRevision: "PASS" as const,
    nativeAcceptance: "BLOCKED" as const,
    multiCutCoverage,
    primaryVideoCutCount: orderedPrimaryCuts.length,
    orderedPrimaryCuts,
    titleCount,
    musicCount,
    ...(referenceCheck ?? {}),
    revisionId,
    project: envelope.project,
    envelopeDigest: envelope.envelopeDigest,
    manifestDigest: manifest.manifestDigest,
    artifactDigest: artifact.digest,
    declaredXmlVersion: artifact.declaredXmlVersion,
    approvalDigest: explicitApproval.approvalDigest,
    nativeLimitations: manifest.degradedFeatures,
    briefDigest: acceptedBrief.digest,
    selectionDigest: envelope.lineage.selectionRef?.selectionDigest,
    sourceDigests,
  };
}

function parseVersionedOptions(flags: string[]): VerifyVersionedDeliveryOptions | null {
  const options: VerifyVersionedDeliveryOptions = {};
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--require-multi-cut") {
      options.requireMultiCut = true;
    } else if (flag === "--reference") {
      const next = flags[i + 1];
      if (!next || next.startsWith("--") || options.referencePath !== undefined) return null;
      options.referencePath = next;
      i++;
    } else {
      return null;
    }
  }
  return options;
}

async function main(args: string[]) {
  if (args[0] === "versioned" && args.length >= 4) {
    const [, storePath, revisionId, digest, ...flags] = args;
    const options = parseVersionedOptions(flags);
    if (options) return verifyVersionedDelivery(storePath!, revisionId!, digest!, options);
  }
  if (args.length === 1 && args[0] !== "versioned") return verifyDeliveryInputs(args[0]!);
  console.error([
    "Usage: node --import tsx scripts/manual-delivery-inputs.ts PINS_JSON",
    "       node --import tsx scripts/manual-delivery-inputs.ts versioned STORE_DIRECTORY REVISION_ID ENVELOPE_DIGEST [--require-multi-cut] [--reference REFERENCE_JSON]",
  ].join("\n"));
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await main(process.argv.slice(2));
    if (report) console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
