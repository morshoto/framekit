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
}

function compareRationalTime(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): number {
  const diff = BigInt(left.value) * BigInt(right.timescale) - BigInt(right.value) * BigInt(left.timescale);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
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
  const titleCount = manifest.occurrences.filter((occ) => occ.role === "title").length;
  const musicCount = manifest.occurrences.filter((occ) => occ.role === "music").length;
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

  return {
    offlineRevision: "PASS" as const,
    nativeAcceptance: "BLOCKED" as const,
    multiCutCoverage,
    primaryVideoCutCount: orderedPrimaryCuts.length,
    orderedPrimaryCuts,
    titleCount,
    musicCount,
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

async function main(args: string[]) {
  if (args[0] === "versioned" && args.length === 4) {
    const [, storePath, revisionId, digest] = args;
    return verifyVersionedDelivery(storePath!, revisionId!, digest!);
  }
  if (args.length === 1 && args[0] !== "versioned") return verifyDeliveryInputs(args[0]!);
  console.error([
    "Usage: node --import tsx scripts/manual-delivery-inputs.ts PINS_JSON",
    "       node --import tsx scripts/manual-delivery-inputs.ts versioned STORE_DIRECTORY REVISION_ID ENVELOPE_DIGEST",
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
