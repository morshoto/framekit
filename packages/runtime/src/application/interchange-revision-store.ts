import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link as nodeLink,
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  open as nodeOpen,
  readdir as nodeReaddir,
  realpath as nodeRealpath,
  stat as nodeStat,
  unlink as nodeUnlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sameMediaSourceIdentity, type MediaSourceIdentity } from "../domain/media.js";
import type { ManagedArtifact } from "../domain/ports.js";
import type { ContextRevision, RationalTime } from "../domain/primitives.js";
import {
  verifyAnalysisEvidence,
  type AnalysisArtifactStore,
  type AnalysisEvidenceContext,
  type AnalysisRef,
  type AnalysisSourceVerifier,
} from "../planning/analysis-evidence.js";
import type { AcceptedCreativeBrief } from "../planning/creative-brief.js";
import { hasValidEditDecisionPlanDigest, type EditDecisionPlan } from "../planning/edit-decision-plan.js";
import { timelineIrDigest } from "../timeline/editing-session.js";
import { parseRational } from "../timeline/rational-time.js";
import {
  assertCurrentAcceptedBrief,
  type CreativeBriefProjectBinding,
  type CreativeBriefStore,
} from "./creative-brief-store.js";
import type { ProjectStore } from "./project-store.js";

export const INTERCHANGE_REVISION_SCHEMA_VERSION = 1 as const;
export const INTERCHANGE_SUBSET_MANIFEST_SCHEMA_VERSION = 1 as const;
export const INTERCHANGE_SELECTION_REF_SCHEMA_VERSION = 1 as const;
export const INTERCHANGE_SUPPORTED_XML_VERSIONS = Object.freeze(["1.10", "1.11"] as const);

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;
const MAX_CLAIM_BYTES = 64 * 1024;
const REVISION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PREFIXED_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const XML_VERSION_PATTERN = /^\d+\.\d+$/;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Explicit durability scope: process-crash and boundary-fault tested, not physical power-loss proof. */
export const INTERCHANGE_DURABILITY_CONTRACT = Object.freeze({
  schemaVersion: 1 as const,
  requiresCooperatingWriters: true as const,
  claimsPhysicalPowerLossDurability: false as const,
  testedBoundaries: Object.freeze([
    "claim-write-sync",
    "artifact-blob-link-sync",
    "output-file-link-sync",
    "envelope-commit-link-sync",
    "claim-cleanup-unlink-sync",
  ] as const),
  syncPrimitives: Object.freeze(["file-fsync", "parent-directory-fsync", "create-only-wx-link"] as const),
  limits: Object.freeze([
    "Guarantees are validated for local POSIX filesystems with cooperating Framekit writers and process-level crashes or injected boundary failures.",
    "Does not claim physical power-loss durability: storage write caches, controller flush behavior (e.g. F_FULLFSYNC), mount options, and network filesystems are outside the tested contract.",
    "Does not fence non-cooperating external writers or native Final Cut Pro library access.",
    "An interrupted publication before envelope commit leaves an explicit claim marker and refuses silent overwrite or blind replay.",
  ] as const),
});

export type InterchangeRevisionKind = "framekit-artifact" | "external-export";

export type InterchangeRevisionErrorCode =
  | "INTERCHANGE_INVALID_INPUT"
  | "INTERCHANGE_XML_INVALID"
  | "INTERCHANGE_XML_VERSION_UNSUPPORTED"
  | "INTERCHANGE_MANIFEST_INCONSISTENT"
  | "INTERCHANGE_TRUST_BOUNDARY_VIOLATION"
  | "INTERCHANGE_STALE_EVIDENCE"
  | "INTERCHANGE_EVIDENCE_TAMPERED"
  | "INTERCHANGE_REVISION_EXISTS"
  | "INTERCHANGE_REVISION_NOT_FOUND"
  | "INTERCHANGE_OUTPUT_COLLISION"
  | "INTERCHANGE_PUBLICATION_UNCERTAIN"
  | "INTERCHANGE_SCHEMA_UNSUPPORTED"
  | "INTERCHANGE_ENVELOPE_CORRUPT"
  | "INTERCHANGE_STORAGE_FAILED";

export class InterchangeRevisionError extends Error {
  public readonly code: InterchangeRevisionErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: InterchangeRevisionErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "InterchangeRevisionError";
    this.code = code;
    this.details = details;
  }
}

export interface InterchangeDocumentLocalId {
  elementKind: "format" | "asset" | "effect" | "media" | "project" | "event" | "sequence";
  localId: string;
  declaredUid?: string;
  declaredUrl?: string;
  representationKind?: "original-media" | "proxy-media" | "unknown";
  scope: "document-local";
}

export interface InterchangeOriginalSourceRecord {
  identity: MediaSourceIdentity;
  documentLocalAssetIds: string[];
  verification: {
    status: "verified-local-bytes" | "caller-asserted-unverified";
    nativeSourceIdentity: "unverified";
  };
}

export interface InterchangeOccurrenceIdentity {
  occurrenceId: string;
  identityOrigin: "framekit-ir" | "metadata-anchor" | "explicit-selection";
  originalSourceMediaId?: string;
  documentLocalAssetId?: string;
  documentLocalEffectId?: string;
  documentLocalOrdinal?: number;
  attachedToOccurrenceId?: string;
  lane: number;
  role: "video" | "audio" | "music" | "title";
  titleText?: string;
  timelineRange: { startTime: RationalTime; durationTime: RationalTime };
  sourceRange?: { startTime: RationalTime; durationTime: RationalTime };
}

export interface InterchangeSubsetManifestInput {
  subsetId: string;
  xmlVersion: string;
  supportedFeatures: string[];
  unsupportedFeatures: string[];
  degradedFeatures: string[];
  targetDeclaration?: {
    libraryUid?: string;
    eventUid?: string;
    projectUid?: string;
    sequenceUid?: string;
    nativeTargetIdentity: "unverified";
  };
  documentLocalIds: InterchangeDocumentLocalId[];
  originalSources: InterchangeOriginalSourceRecord[];
  occurrences: InterchangeOccurrenceIdentity[];
}

export interface InterchangeSubsetManifest extends InterchangeSubsetManifestInput {
  schemaVersion: typeof INTERCHANGE_SUBSET_MANIFEST_SCHEMA_VERSION;
  manifestDigest: string;
}

export interface InterchangeSelectionEntry {
  occurrenceId: string;
  originalSourceMediaId: string;
  originalSourceDigest: string;
  documentLocalAssetId: string;
  documentLocalOrdinal: number;
  sourceRange: { startTime: RationalTime; durationTime: RationalTime };
}

export interface InterchangeSelectionReferenceInput {
  targetArtifactDigest: string;
  selections: InterchangeSelectionEntry[];
}

export interface InterchangeSelectionReference extends InterchangeSelectionReferenceInput {
  schemaVersion: typeof INTERCHANGE_SELECTION_REF_SCHEMA_VERSION;
  selectionDigest: string;
}

export interface InterchangeLineageReference {
  parentRevisionId?: string;
  parentEnvelopeDigest?: string;
  parentArtifactDigest?: string;
  externalSourceRevisionId?: string;
  externalSourceEnvelopeDigest?: string;
  externalSourceArtifactDigest?: string;
  selectionRef?: InterchangeSelectionReference;
}

export interface InterchangeProjectProvenance {
  projectId: string;
  sequenceId: string;
  revision: ContextRevision;
  timelineDigest: string;
}

export interface InterchangeEditPlanProvenance {
  planDigest: string;
  inputDigest: string;
  occurrenceId: string;
  revision: ContextRevision;
  acceptedBrief: AcceptedCreativeBrief;
}

/** Explicit boundary between locally verified evidence and unverified native claims. */
export interface InterchangeTrustBoundary {
  projectIdentity: "store-verified" | "caller-supplied-unverified";
  sourceBytes: "verified-local-bytes" | "caller-asserted-unverified";
  briefApproval: "store-verified" | "caller-supplied-unverified" | "not-applicable";
  editDecisionPlan: "digest-verified" | "caller-supplied-unverified" | "not-applicable";
  analysisEvidence: "store-verified" | "caller-supplied-unverified" | "not-applicable";
  nativeTargetIdentity: "unverified";
  nativeSourceIdentity: "unverified";
  nativeOccurrenceIdentity: "unverified";
  nativeExecutionAuthorized: false;
}

export interface InterchangeApprovalProvenance {
  boundary: InterchangeTrustBoundary;
  acceptedBrief?: AcceptedCreativeBrief;
  briefProjectBinding?: CreativeBriefProjectBinding;
  editDecisionPlan?: InterchangeEditPlanProvenance;
  analysisRefs: AnalysisRef[];
  explicitApproval?: {
    kind: "headless-rough-cut" | "manual-delivery" | "manual-round-trip-selection";
    approvalDigest: string;
    approvedAt: string;
    nativeExecutionAuthorized: false;
  };
}

export interface InterchangeArtifactRecord {
  format: "fcpxml";
  declaredXmlVersion: string;
  digest: string;
  byteLength: number;
  mediaType: "application/xml";
  publishedPath?: string;
}

export interface InterchangeRevisionEnvelope {
  schemaVersion: typeof INTERCHANGE_REVISION_SCHEMA_VERSION;
  revisionId: string;
  kind: InterchangeRevisionKind;
  createdAt: string;
  artifact: InterchangeArtifactRecord;
  project: InterchangeProjectProvenance;
  approval: InterchangeApprovalProvenance;
  manifest: InterchangeSubsetManifest;
  lineage: InterchangeLineageReference;
  envelopeDigest: string;
}

export interface StoredInterchangeRevision {
  envelope: InterchangeRevisionEnvelope;
  bytes: Uint8Array;
}

export interface InterchangeRevisionSummary {
  revisionId: string;
  kind: InterchangeRevisionKind;
  createdAt: string;
  declaredXmlVersion: string;
  artifactDigest: string;
  envelopeDigest: string;
  projectId: string;
  sequenceId: string;
  parentRevisionId?: string;
  publishedPath?: string;
}

export interface InterchangePublicationVerificationInput {
  projectStore?: ProjectStore;
  briefStore?: CreativeBriefStore;
  editDecisionPlan?: EditDecisionPlan;
  analysis?: {
    artifacts: AnalysisArtifactStore;
    contexts: readonly AnalysisEvidenceContext[];
  };
  verifySource?: AnalysisSourceVerifier;
}

export interface PublishInterchangeRevisionRequest {
  revisionId: string;
  kind: InterchangeRevisionKind;
  createdAt: string;
  declaredXmlVersion: string;
  bytes: Uint8Array;
  project: InterchangeProjectProvenance;
  manifest: InterchangeSubsetManifest;
  approval: InterchangeApprovalProvenance;
  lineage: InterchangeLineageReference;
  outputPath?: string;
  verification?: InterchangePublicationVerificationInput;
}

export interface ReadInterchangeRevisionOptions {
  verifyPublishedOutput?: boolean;
  migrations?: readonly InterchangeEnvelopeMigration[];
}

export interface InterchangeEnvelopeMigration {
  fromSchemaVersion: number;
  toSchemaVersion: number;
  migrate(input: unknown): unknown;
}

export interface InterchangePublicationClaim {
  schemaVersion: 1;
  revisionId: string;
  envelopeDigest: string;
  artifactDigest: string;
  declaredXmlVersion: string;
  createdAt: string;
  publishedPath?: string;
}

export type InterchangePublicationStatus =
  | "complete"
  | "uncertain-incomplete"
  | "uncertain-committed-pending-cleanup"
  | "corrupt"
  | "not-found";

export interface InterchangePublicationInspection {
  status: InterchangePublicationStatus;
  revisionId: string;
  claim?: InterchangePublicationClaim;
  observed: {
    claimExists: boolean;
    envelopeExists: boolean;
    envelopeValid?: boolean;
    artifactExists: boolean;
    artifactDigestMatches?: boolean;
    outputExists?: boolean;
    outputDigestMatches?: boolean;
  };
  reason?: string;
}

export type InterchangePublicationReconciliation =
  | { status: "completed"; revision: StoredInterchangeRevision }
  | { status: "already-complete"; revision: StoredInterchangeRevision }
  | {
      status: "incomplete-uncertain";
      inspection: InterchangePublicationInspection;
      nextAction: "inspect-artifacts-and-use-new-revision-id";
    };

export interface InterchangeRevisionStore {
  publish(request: PublishInterchangeRevisionRequest): Promise<StoredInterchangeRevision>;
  read(revisionId: string, options?: ReadInterchangeRevisionOptions): Promise<StoredInterchangeRevision>;
  list(): Promise<InterchangeRevisionSummary[]>;
  inspectPublication(revisionId: string): Promise<InterchangePublicationInspection>;
  listUncertainPublications(): Promise<InterchangePublicationInspection[]>;
  reconcilePublication(revisionId: string): Promise<InterchangePublicationReconciliation>;
}

/** Injectable filesystem boundary for deterministic fault injection at durable boundaries. */
export interface InterchangeStoreFileSystem {
  mkdir(path: string, options: { recursive: true }): Promise<void>;
  writeExclusiveAndSync(path: string, data: Uint8Array): Promise<void>;
  readRegularNoFollow(path: string, maxBytes: number): Promise<Uint8Array>;
  link(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  syncDir(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; dev: number; ino: number; size: number }>;
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; dev: number; ino: number; size: number }>;
  realpath(path: string): Promise<string>;
}

export interface FileInterchangeRevisionStoreOptions {
  fs?: InterchangeStoreFileSystem;
  supportedXmlVersions?: readonly string[];
  migrations?: readonly InterchangeEnvelopeMigration[];
}

export interface InMemoryInterchangeRevisionStoreOptions {
  supportedXmlVersions?: readonly string[];
}

const defaultFileSystem: InterchangeStoreFileSystem = {
  mkdir: async (path, options) => {
    await nodeMkdir(path, options);
  },
  writeExclusiveAndSync: async (path, data) => {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
    const handle = await nodeOpen(path, flags, 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  readRegularNoFollow: async (path, maxBytes) => {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
    const handle = await nodeOpen(path, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) {
        throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `file is not a bounded regular file: ${path}`, {
          path,
          size: info.size,
          maxBytes,
        });
      }
      const bytes = await handle.readFile();
      if (bytes.byteLength > maxBytes) {
        throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `file exceeded maximum size while reading: ${path}`, {
          path,
          byteLength: bytes.byteLength,
          maxBytes,
        });
      }
      return Uint8Array.from(bytes);
    } finally {
      await handle.close();
    }
  },
  link: async (from, to) => {
    await nodeLink(from, to);
  },
  unlink: async (path) => {
    await nodeUnlink(path);
  },
  syncDir: async (path) => {
    let handle;
    try {
      handle = await nodeOpen(path, fsConstants.O_RDONLY);
    } catch (error) {
      if (isFsCode(error, "EISDIR") || isFsCode(error, "EACCES") || isFsCode(error, "EINVAL")) return;
      throw error;
    }
    try {
      await handle.sync();
    } catch (error) {
      if (isFsCode(error, "EINVAL") || isFsCode(error, "EBADF") || isFsCode(error, "EROFS")) return;
      throw error;
    } finally {
      await handle.close();
    }
  },
  readdir: async (path) => nodeReaddir(path),
  lstat: async (path) => nodeLstat(path),
  stat: async (path) => nodeStat(path),
  realpath: async (path) => nodeRealpath(path),
};

export function createDefaultInterchangeStoreFileSystem(): InterchangeStoreFileSystem {
  return { ...defaultFileSystem };
}

/** Extract the root `<fcpxml version="...">` attribute from exact UTF-8 XML bytes without external parsers. */
export function extractDeclaredFcpxmlVersion(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "FCPXML payload must be non-empty bounded bytes");
  }
  let text: string;
  try {
    text = UTF8_FATAL_DECODER.decode(bytes);
  } catch (error) {
    throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "FCPXML payload is not valid UTF-8", undefined, { cause: error });
  }
  if (text.includes("\0")) {
    throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "FCPXML payload contains NUL bytes");
  }
  let cursor = text.startsWith("\uFEFF") ? 1 : 0;
  let sawXmlDeclaration = false;
  let sawDoctype = false;

  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor++;
    if (cursor >= text.length) break;

    if (text.startsWith("<?", cursor)) {
      const end = text.indexOf("?>", cursor + 2);
      if (end < 0) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unterminated XML processing instruction");
      }
      const targetMatch = /^<\?([A-Za-z_][\w.:-]*)/.exec(text.slice(cursor, end + 2));
      if (!targetMatch) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "malformed XML processing instruction");
      }
      if (targetMatch[1]!.toLowerCase() === "xml") {
        if (sawXmlDeclaration || sawDoctype) {
          throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unexpected duplicate or misplaced XML declaration");
        }
        sawXmlDeclaration = true;
      }
      cursor = end + 2;
      continue;
    }

    if (text.startsWith("<!--", cursor)) {
      const end = text.indexOf("-->", cursor + 4);
      if (end < 0) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unterminated XML comment");
      }
      cursor = end + 3;
      continue;
    }

    if (text.startsWith("<!DOCTYPE", cursor)) {
      if (sawDoctype) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "duplicate DOCTYPE declaration");
      }
      sawDoctype = true;
      const end = scanSimpleDoctypeEnd(text, cursor);
      const doctypeSlice = text.slice(cursor, end + 1);
      if (doctypeSlice.includes("[") || /<!ENTITY/i.test(doctypeSlice)) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "internal DTD subsets and entity declarations are not permitted");
      }
      if (!/^<!DOCTYPE\s+fcpxml(?:\s|>)/.test(doctypeSlice)) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "DOCTYPE root element must be fcpxml");
      }
      cursor = end + 1;
      continue;
    }

    if (text.startsWith("<fcpxml", cursor)) {
      const afterName = text[cursor + 7];
      if (afterName !== undefined && !/[\s/>]/.test(afterName)) {
        throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "root element must be <fcpxml>");
      }
      const tagEnd = findOpeningTagEnd(text, cursor);
      const attrSource = text.slice(cursor + 7, tagEnd).replace(/\/$/, "");
      return parseUniqueVersionAttribute(attrSource);
    }

    throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "root element must be <fcpxml>");
  }

  throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "missing root <fcpxml> element");
}

function scanSimpleDoctypeEnd(text: string, start: number): number {
  let quote: string | undefined;
  for (let i = start + 9; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "internal DTD subsets and entity declarations are not permitted");
    }
    if (ch === ">") return i;
  }
  throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unterminated DOCTYPE declaration");
}

function findOpeningTagEnd(text: string, start: number): number {
  let quote: string | undefined;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "malformed <fcpxml> start tag");
    }
    if (ch === ">") return i;
  }
  throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unterminated <fcpxml> start tag");
}

function parseUniqueVersionAttribute(attributeSource: string): string {
  let cursor = 0;
  let version: string | undefined;
  const seen = new Set<string>();

  while (cursor < attributeSource.length) {
    while (cursor < attributeSource.length && /\s/.test(attributeSource[cursor]!)) cursor++;
    if (cursor >= attributeSource.length) break;

    const nameMatch = /^([A-Za-z_][\w.:-]*)\s*=\s*/.exec(attributeSource.slice(cursor));
    if (!nameMatch) {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "malformed attribute on <fcpxml> root element");
    }
    const name = nameMatch[1]!;
    cursor += nameMatch[0]!.length;
    const quote = attributeSource[cursor];
    if (quote !== '"' && quote !== "'") {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "attribute values on <fcpxml> must be quoted");
    }
    cursor++;
    const valueEnd = attributeSource.indexOf(quote, cursor);
    if (valueEnd < 0) {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "unterminated attribute value on <fcpxml>");
    }
    const value = attributeSource.slice(cursor, valueEnd);
    cursor = valueEnd + 1;

    if (seen.has(name)) {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", `duplicate attribute "${name}" on <fcpxml>`);
    }
    seen.add(name);
    if (name === "version") version = value;

    if (cursor < attributeSource.length && !/\s/.test(attributeSource[cursor]!)) {
      throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "missing whitespace between <fcpxml> attributes");
    }
  }

  if (!version || !XML_VERSION_PATTERN.test(version)) {
    throw new InterchangeRevisionError("INTERCHANGE_XML_INVALID", "root <fcpxml> must declare a valid numeric version attribute");
  }
  return version;
}

export function buildInterchangeSubsetManifest(input: InterchangeSubsetManifestInput): InterchangeSubsetManifest {
  const normalized: Omit<InterchangeSubsetManifest, "manifestDigest"> = {
    schemaVersion: INTERCHANGE_SUBSET_MANIFEST_SCHEMA_VERSION,
    subsetId: input.subsetId,
    xmlVersion: input.xmlVersion,
    supportedFeatures: [...input.supportedFeatures].sort(),
    unsupportedFeatures: [...input.unsupportedFeatures].sort(),
    degradedFeatures: [...input.degradedFeatures].sort(),
    ...(input.targetDeclaration ? { targetDeclaration: structuredClone(input.targetDeclaration) } : {}),
    documentLocalIds: structuredClone(input.documentLocalIds),
    originalSources: structuredClone(input.originalSources),
    occurrences: structuredClone(input.occurrences),
  };
  const manifest: InterchangeSubsetManifest = {
    ...normalized,
    manifestDigest: digestCanonical(normalized),
  };
  validateSubsetManifest(manifest);
  return manifest;
}

export function buildInterchangeSelectionReference(input: InterchangeSelectionReferenceInput): InterchangeSelectionReference {
  const normalized: Omit<InterchangeSelectionReference, "selectionDigest"> = {
    schemaVersion: INTERCHANGE_SELECTION_REF_SCHEMA_VERSION,
    targetArtifactDigest: input.targetArtifactDigest,
    selections: structuredClone(input.selections),
  };
  const ref: InterchangeSelectionReference = {
    ...normalized,
    selectionDigest: digestCanonical(normalized),
  };
  validateSelectionReference(ref);
  return ref;
}

export function computeInterchangeEnvelopeDigest(envelope: Omit<InterchangeRevisionEnvelope, "envelopeDigest"> | InterchangeRevisionEnvelope): string {
  const { envelopeDigest: _ignored, ...content } = envelope as InterchangeRevisionEnvelope;
  return digestCanonical(content);
}

/** Convert a persisted interchange revision into Framekit's existing ManagedArtifact port shape. */
export function toManagedFcpxmlArtifact(stored: StoredInterchangeRevision): ManagedArtifact {
  const path = stored.envelope.artifact.publishedPath;
  if (!path) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_INVALID_INPUT",
      "interchange revision does not have a published output path for ManagedArtifact conversion",
      { revisionId: stored.envelope.revisionId },
    );
  }
  return {
    id: stored.envelope.revisionId,
    path,
    format: "fcpxml",
    digest: stored.envelope.artifact.digest,
  };
}

export function decodeInterchangeRevisionEnvelope(
  input: string | unknown,
  options: { migrations?: readonly InterchangeEnvelopeMigration[] } = {},
): InterchangeRevisionEnvelope {
  let value: unknown;
  try {
    value = typeof input === "string" ? JSON.parse(input) : structuredClone(input);
  } catch (error) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope JSON is malformed", undefined, { cause: error });
  }

  let record = asRecord(value);
  if (!record) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope must be a JSON object");
  }

  if (typeof record.schemaVersion !== "number" || !Number.isSafeInteger(record.schemaVersion)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope schemaVersion must be an integer");
  }

  if (record.schemaVersion > INTERCHANGE_REVISION_SCHEMA_VERSION) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_SCHEMA_UNSUPPORTED",
      `unsupported interchange revision schemaVersion: ${record.schemaVersion}`,
      {
        receivedSchemaVersion: record.schemaVersion,
        supportedSchemaVersion: INTERCHANGE_REVISION_SCHEMA_VERSION,
      },
    );
  }

  if (record.schemaVersion < INTERCHANGE_REVISION_SCHEMA_VERSION) {
    const migrations = options.migrations ?? [];
    const visited = new Set<number>([record.schemaVersion]);
    while (record.schemaVersion !== INTERCHANGE_REVISION_SCHEMA_VERSION) {
      const currentVersion = record.schemaVersion as number;
      const migration = migrations.find((candidate) => candidate.fromSchemaVersion === currentVersion);
      if (!migration) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_SCHEMA_UNSUPPORTED",
          `no migration registered from interchange schemaVersion ${currentVersion} to ${INTERCHANGE_REVISION_SCHEMA_VERSION}`,
          {
            receivedSchemaVersion: currentVersion,
            supportedSchemaVersion: INTERCHANGE_REVISION_SCHEMA_VERSION,
          },
        );
      }
      if (!Number.isSafeInteger(migration.toSchemaVersion) || migration.toSchemaVersion <= currentVersion || visited.has(migration.toSchemaVersion)) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_SCHEMA_UNSUPPORTED",
          `invalid or cyclic migration from schemaVersion ${currentVersion} to ${migration.toSchemaVersion}`,
        );
      }
      let migrated: unknown;
      try {
        migrated = migration.migrate(structuredClone(record));
      } catch (error) {
        throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope migration failed", undefined, { cause: error });
      }
      const migratedRecord = asRecord(migrated);
      if (!migratedRecord || migratedRecord.schemaVersion !== migration.toSchemaVersion) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_ENVELOPE_CORRUPT",
          `migration did not produce expected schemaVersion ${migration.toSchemaVersion}`,
        );
      }
      visited.add(migration.toSchemaVersion);
      record = migratedRecord;
    }
  }

  const envelope = record as unknown as InterchangeRevisionEnvelope;
  validateEnvelopeStructureAndDigests(envelope);
  return structuredClone(envelope);
}

export class FileInterchangeRevisionStore implements InterchangeRevisionStore {
  private readonly rootDir: string;
  private readonly fs: InterchangeStoreFileSystem;
  private readonly supportedXmlVersions: ReadonlySet<string>;
  private readonly migrations: readonly InterchangeEnvelopeMigration[];

  public constructor(directory: string, options: FileInterchangeRevisionStoreOptions = {}) {
    if (!directory || typeof directory !== "string" || !directory.trim()) {
      throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "store directory is required");
    }
    this.rootDir = resolve(directory);
    this.fs = options.fs ?? defaultFileSystem;
    const versions = options.supportedXmlVersions ?? INTERCHANGE_SUPPORTED_XML_VERSIONS;
    if (versions.length === 0 || !versions.every((v) => XML_VERSION_PATTERN.test(v))) {
      throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "supportedXmlVersions must contain valid XML version strings");
    }
    this.supportedXmlVersions = new Set(versions);
    this.migrations = options.migrations ?? [];
  }

  public async publish(request: PublishInterchangeRevisionRequest): Promise<StoredInterchangeRevision> {
    const prepared = await preparePublication(
      request,
      this.supportedXmlVersions,
      (id) => this.read(id),
    );

    const claimPath = this.claimPath(prepared.envelope.revisionId);
    const envelopePath = this.envelopePath(prepared.envelope.revisionId);
    const artifactPath = this.artifactPath(prepared.envelope.artifact.digest);

    // Pre-check pending claims first (uncertain state takes precedence over existence)
    if (await this.pathExists(claimPath)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `revision has an existing claim from an in-progress or interrupted publication: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId, nextAction: "inspect-or-reconcile" },
      );
    }
    if (await this.pathExists(envelopePath)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_REVISION_EXISTS",
        `interchange revision already exists: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId },
      );
    }

    const resolvedOutputPath = prepared.resolvedOutputPath;
    if (resolvedOutputPath !== undefined) {
      await this.assertOutputPathSafeAndAbsent(resolvedOutputPath, prepared.envelope.manifest.originalSources);
    }

    await this.ensureDirectories();

    const claim: InterchangePublicationClaim = {
      schemaVersion: 1,
      revisionId: prepared.envelope.revisionId,
      envelopeDigest: prepared.envelope.envelopeDigest,
      artifactDigest: prepared.envelope.artifact.digest,
      declaredXmlVersion: prepared.envelope.artifact.declaredXmlVersion,
      createdAt: prepared.envelope.createdAt,
      ...(resolvedOutputPath !== undefined ? { publishedPath: resolvedOutputPath } : {}),
    };
    const claimBytes = Buffer.from(`${stableJson(claim)}\n`, "utf8");

    // Boundary 1: Durable create-only claim marker
    try {
      await this.fs.writeExclusiveAndSync(claimPath, claimBytes);
      await this.fs.syncDir(this.claimsDir());
    } catch (error) {
      if (isFsCode(error, "EEXIST")) {
        if (await this.pathExists(envelopePath)) {
          throw new InterchangeRevisionError(
            "INTERCHANGE_REVISION_EXISTS",
            `interchange revision already exists: ${prepared.envelope.revisionId}`,
            { revisionId: prepared.envelope.revisionId },
            { cause: error },
          );
        }
        throw new InterchangeRevisionError(
          "INTERCHANGE_PUBLICATION_UNCERTAIN",
          `revision claim already exists: ${prepared.envelope.revisionId}`,
          { revisionId: prepared.envelope.revisionId, boundary: "claim-write-sync" },
          { cause: error },
        );
      }
      if (await this.pathExists(claimPath)) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_PUBLICATION_UNCERTAIN",
          `publication interrupted during claim boundary: ${prepared.envelope.revisionId}`,
          { revisionId: prepared.envelope.revisionId, boundary: "claim-write-sync" },
          { cause: error },
        );
      }
      throw new InterchangeRevisionError(
        "INTERCHANGE_STORAGE_FAILED",
        `could not create publication claim: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId, boundary: "claim-write-sync" },
        { cause: error },
      );
    }

    // After Boundary 1, the claim marker is durably on disk. Any subsequent
    // failure retains the claim so blind replay or silent overwrite cannot occur.

    // Boundary 2: Content-addressed exact artifact bytes (create-only)
    try {
      await this.writeContentAddressedArtifact(artifactPath, prepared.bytes, prepared.envelope.artifact.digest);
    } catch (error) {
      if (error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_EVIDENCE_TAMPERED") {
        throw error;
      }
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `publication interrupted while persisting exact artifact bytes: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId, boundary: "artifact-blob-link-sync" },
        { cause: error },
      );
    }

    // Boundary 3: Optional create-only deliverable output file
    if (resolvedOutputPath !== undefined) {
      try {
        await this.assertOutputPathSafeAndAbsent(resolvedOutputPath, prepared.envelope.manifest.originalSources);
        await this.writeCreateOnlyFile(resolvedOutputPath, prepared.bytes);
      } catch (error) {
        if (error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_OUTPUT_COLLISION") {
          throw error;
        }
        if (isFsCode(error, "EEXIST")) {
          throw new InterchangeRevisionError(
            "INTERCHANGE_OUTPUT_COLLISION",
            `output path already exists: ${resolvedOutputPath}`,
            { revisionId: prepared.envelope.revisionId, outputPath: resolvedOutputPath },
            { cause: error },
          );
        }
        throw new InterchangeRevisionError(
          "INTERCHANGE_PUBLICATION_UNCERTAIN",
          `publication interrupted while writing create-only output file: ${prepared.envelope.revisionId}`,
          { revisionId: prepared.envelope.revisionId, boundary: "output-file-link-sync", outputPath: resolvedOutputPath },
          { cause: error },
        );
      }
    }

    // Re-check sources right before committing envelope to catch concurrent source mutations
    if (request.verification?.verifySource) {
      try {
        for (const source of prepared.envelope.manifest.originalSources) {
          await request.verification.verifySource(structuredClone(source.identity));
        }
      } catch (error) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_STALE_EVIDENCE",
          "registered original source changed during publication; envelope was not committed",
          { revisionId: prepared.envelope.revisionId, boundary: "pre-envelope-source-recheck" },
          { cause: error },
        );
      }
    }

    // Boundary 4: Durable create-only envelope commit
    const envelopeBytes = Buffer.from(`${stableJson(prepared.envelope)}\n`, "utf8");
    try {
      await this.writeCreateOnlyFile(envelopePath, envelopeBytes);
    } catch (error) {
      if (isFsCode(error, "EEXIST")) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_REVISION_EXISTS",
          `interchange revision envelope already exists: ${prepared.envelope.revisionId}`,
          { revisionId: prepared.envelope.revisionId, boundary: "envelope-commit-link-sync" },
          { cause: error },
        );
      }
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `publication interrupted while committing revision envelope: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId, boundary: "envelope-commit-link-sync" },
        { cause: error },
      );
    }

    // Boundary 5: Claim cleanup after envelope is durably committed
    try {
      await this.fs.unlink(claimPath);
      await this.fs.syncDir(this.claimsDir());
    } catch (error) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `revision envelope committed but claim cleanup was interrupted: ${prepared.envelope.revisionId}`,
        {
          revisionId: prepared.envelope.revisionId,
          boundary: "claim-cleanup-unlink-sync",
          nextAction: "reconcile-publication",
        },
        { cause: error },
      );
    }

    return {
      envelope: structuredClone(prepared.envelope),
      bytes: Uint8Array.from(prepared.bytes),
    };
  }

  public async read(
    revisionId: string,
    options: ReadInterchangeRevisionOptions = {},
  ): Promise<StoredInterchangeRevision> {
    validateRevisionId(revisionId);
    const claimPath = this.claimPath(revisionId);
    if (await this.pathExists(claimPath)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `revision has a pending publication claim and requires inspection or reconciliation: ${revisionId}`,
        { revisionId, nextAction: "inspect-or-reconcile" },
      );
    }
    const stored = await this.readCommittedUncheckedClaim(revisionId, options);
    if (await this.pathExists(claimPath)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_PUBLICATION_UNCERTAIN",
        `revision claim appeared during readback: ${revisionId}`,
        { revisionId, nextAction: "inspect-or-reconcile" },
      );
    }
    return stored;
  }

  public async list(): Promise<InterchangeRevisionSummary[]> {
    let entries: string[];
    try {
      entries = await this.fs.readdir(this.revisionsDir());
    } catch (error) {
      if (isFsCode(error, "ENOENT")) return [];
      throw new InterchangeRevisionError("INTERCHANGE_STORAGE_FAILED", "could not list interchange revisions", undefined, { cause: error });
    }
    const summaries: InterchangeRevisionSummary[] = [];
    for (const name of entries.sort()) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const revisionId = name.slice(0, -".json".length);
      validateRevisionId(revisionId);
      const { envelope } = await this.read(revisionId);
      summaries.push(toSummary(envelope));
    }
    return summaries;
  }

  public async inspectPublication(revisionId: string): Promise<InterchangePublicationInspection> {
    validateRevisionId(revisionId);
    const claimPath = this.claimPath(revisionId);
    const envelopePath = this.envelopePath(revisionId);

    const claimExists = await this.pathExists(claimPath);
    const envelopeExists = await this.pathExists(envelopePath);

    if (!claimExists && !envelopeExists) {
      return {
        status: "not-found",
        revisionId,
        observed: { claimExists: false, envelopeExists: false, artifactExists: false },
      };
    }

    let claim: InterchangePublicationClaim | undefined;
    if (claimExists) {
      try {
        claim = await this.readClaim(claimPath, revisionId);
      } catch (error) {
        return {
          status: "corrupt",
          revisionId,
          observed: { claimExists: true, envelopeExists, artifactExists: false },
          reason: error instanceof Error ? error.message : "claim file is corrupt or unreadable",
        };
      }
    }

    if (!claimExists && envelopeExists) {
      try {
        const stored = await this.readCommittedUncheckedClaim(revisionId, { verifyPublishedOutput: true });
        return {
          status: "complete",
          revisionId,
          observed: {
            claimExists: false,
            envelopeExists: true,
            envelopeValid: true,
            artifactExists: true,
            artifactDigestMatches: true,
            ...(stored.envelope.artifact.publishedPath !== undefined
              ? { outputExists: true, outputDigestMatches: true }
              : {}),
          },
        };
      } catch (error) {
        return {
          status: "corrupt",
          revisionId,
          observed: { claimExists: false, envelopeExists: true, envelopeValid: false, artifactExists: false },
          reason: error instanceof Error ? error.message : "stored revision failed integrity verification",
        };
      }
    }

    // Claim exists
    const activeClaim = claim!;
    const artifactPath = this.artifactPath(activeClaim.artifactDigest);
    const artifactCheck = await this.checkFileDigest(artifactPath, activeClaim.artifactDigest, MAX_ARTIFACT_BYTES);
    const outputCheck = activeClaim.publishedPath !== undefined
      ? await this.checkFileDigest(activeClaim.publishedPath, activeClaim.artifactDigest, MAX_ARTIFACT_BYTES)
      : undefined;

    if (!envelopeExists) {
      return {
        status: "uncertain-incomplete",
        revisionId,
        claim: structuredClone(activeClaim),
        observed: {
          claimExists: true,
          envelopeExists: false,
          artifactExists: artifactCheck.exists,
          ...(artifactCheck.exists ? { artifactDigestMatches: artifactCheck.matches } : {}),
          ...(outputCheck !== undefined
            ? { outputExists: outputCheck.exists, ...(outputCheck.exists ? { outputDigestMatches: outputCheck.matches } : {}) }
            : {}),
        },
        reason: "Publication claim exists without a committed revision envelope; inspect artifacts and publish under a new revisionId.",
      };
    }

    // Both claim and envelope exist: verify full consistency
    try {
      const stored = await this.readCommittedUncheckedClaim(revisionId, {
        verifyPublishedOutput: activeClaim.publishedPath !== undefined,
      });
      if (
        stored.envelope.envelopeDigest !== activeClaim.envelopeDigest
        || stored.envelope.artifact.digest !== activeClaim.artifactDigest
        || stored.envelope.artifact.declaredXmlVersion !== activeClaim.declaredXmlVersion
        || stored.envelope.artifact.publishedPath !== activeClaim.publishedPath
      ) {
        return {
          status: "corrupt",
          revisionId,
          claim: structuredClone(activeClaim),
          observed: {
            claimExists: true,
            envelopeExists: true,
            envelopeValid: false,
            artifactExists: artifactCheck.exists,
            artifactDigestMatches: artifactCheck.matches,
            ...(outputCheck !== undefined ? { outputExists: outputCheck.exists, outputDigestMatches: outputCheck.matches } : {}),
          },
          reason: "Committed envelope does not match its publication claim.",
        };
      }
      return {
        status: "uncertain-committed-pending-cleanup",
        revisionId,
        claim: structuredClone(activeClaim),
        observed: {
          claimExists: true,
          envelopeExists: true,
          envelopeValid: true,
          artifactExists: true,
          artifactDigestMatches: true,
          ...(outputCheck !== undefined ? { outputExists: true, outputDigestMatches: true } : {}),
        },
        reason: "Envelope and artifact bytes match the claim; only claim cleanup remains.",
      };
    } catch (error) {
      return {
        status: "corrupt",
        revisionId,
        claim: structuredClone(activeClaim),
        observed: {
          claimExists: true,
          envelopeExists: true,
          envelopeValid: false,
          artifactExists: artifactCheck.exists,
          ...(artifactCheck.exists ? { artifactDigestMatches: artifactCheck.matches } : {}),
          ...(outputCheck !== undefined
            ? { outputExists: outputCheck.exists, ...(outputCheck.exists ? { outputDigestMatches: outputCheck.matches } : {}) }
            : {}),
        },
        reason: error instanceof Error ? error.message : "committed revision failed verification against claim",
      };
    }
  }

  public async listUncertainPublications(): Promise<InterchangePublicationInspection[]> {
    let entries: string[];
    try {
      entries = await this.fs.readdir(this.claimsDir());
    } catch (error) {
      if (isFsCode(error, "ENOENT")) return [];
      throw new InterchangeRevisionError("INTERCHANGE_STORAGE_FAILED", "could not list publication claims", undefined, { cause: error });
    }
    const inspections: InterchangePublicationInspection[] = [];
    for (const name of entries.sort()) {
      if (!name.endsWith(".claim.json") || name.startsWith(".")) continue;
      const revisionId = name.slice(0, -".claim.json".length);
      if (!REVISION_ID_PATTERN.test(revisionId)) continue;
      inspections.push(await this.inspectPublication(revisionId));
    }
    return inspections;
  }

  public async reconcilePublication(revisionId: string): Promise<InterchangePublicationReconciliation> {
    const inspection = await this.inspectPublication(revisionId);
    if (inspection.status === "not-found") {
      throw new InterchangeRevisionError("INTERCHANGE_REVISION_NOT_FOUND", `interchange revision not found: ${revisionId}`, { revisionId });
    }
    if (inspection.status === "corrupt") {
      throw new InterchangeRevisionError(
        "INTERCHANGE_EVIDENCE_TAMPERED",
        `cannot reconcile corrupt interchange publication: ${inspection.reason ?? revisionId}`,
        { revisionId, inspection },
      );
    }
    if (inspection.status === "complete") {
      const revision = await this.read(revisionId);
      return { status: "already-complete", revision };
    }
    if (inspection.status === "uncertain-incomplete") {
      return {
        status: "incomplete-uncertain",
        inspection,
        nextAction: "inspect-artifacts-and-use-new-revision-id",
      };
    }
    // status === "uncertain-committed-pending-cleanup"
    const revision = await this.readCommittedUncheckedClaim(revisionId, {
      verifyPublishedOutput: inspection.claim?.publishedPath !== undefined,
    });
    const claimPath = this.claimPath(revisionId);
    try {
      await this.fs.unlink(claimPath);
      await this.fs.syncDir(this.claimsDir());
    } catch (error) {
      if (!isFsCode(error, "ENOENT")) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_PUBLICATION_UNCERTAIN",
          `could not finish claim cleanup during reconciliation: ${revisionId}`,
          { revisionId, boundary: "claim-cleanup-unlink-sync" },
          { cause: error },
        );
      }
    }
    return { status: "completed", revision };
  }

  private async readCommittedUncheckedClaim(
    revisionId: string,
    options: ReadInterchangeRevisionOptions,
  ): Promise<StoredInterchangeRevision> {
    const envelopePath = this.envelopePath(revisionId);
    let rawEnvelopeBytes: Uint8Array;
    try {
      rawEnvelopeBytes = await this.fs.readRegularNoFollow(envelopePath, MAX_ENVELOPE_BYTES);
    } catch (error) {
      if (isFsCode(error, "ENOENT")) {
        throw new InterchangeRevisionError("INTERCHANGE_REVISION_NOT_FOUND", `interchange revision not found: ${revisionId}`, { revisionId }, { cause: error });
      }
      if (isFsCode(error, "ELOOP")) {
        throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `envelope path is a symlink: ${envelopePath}`, { revisionId }, { cause: error });
      }
      if (error instanceof InterchangeRevisionError) throw error;
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", `could not read envelope: ${revisionId}`, { revisionId }, { cause: error });
    }

    let envelopeText: string;
    try {
      envelopeText = UTF8_FATAL_DECODER.decode(rawEnvelopeBytes);
    } catch (error) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope file is not valid UTF-8", { revisionId }, { cause: error });
    }

    const envelope = decodeInterchangeRevisionEnvelope(envelopeText, {
      migrations: options.migrations ?? this.migrations,
    });
    if (envelope.revisionId !== revisionId) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_EVIDENCE_TAMPERED",
        `envelope revisionId "${envelope.revisionId}" does not match requested "${revisionId}"`,
        { requested: revisionId, actual: envelope.revisionId },
      );
    }

    const artifactPath = this.artifactPath(envelope.artifact.digest);
    let bytes: Uint8Array;
    try {
      bytes = await this.fs.readRegularNoFollow(artifactPath, MAX_ARTIFACT_BYTES);
    } catch (error) {
      if (isFsCode(error, "ELOOP")) {
        throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `artifact blob path is a symlink: ${artifactPath}`, { revisionId }, { cause: error });
      }
      if (error instanceof InterchangeRevisionError) throw error;
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `persisted artifact bytes are missing or unreadable for ${revisionId}`, { revisionId }, { cause: error });
    }

    verifyBytesMatchArtifactRecord(bytes, envelope.artifact, envelope.manifest.xmlVersion);

    if (options.verifyPublishedOutput && envelope.artifact.publishedPath !== undefined) {
      let publishedBytes: Uint8Array;
      try {
        publishedBytes = await this.fs.readRegularNoFollow(envelope.artifact.publishedPath, MAX_ARTIFACT_BYTES);
      } catch (error) {
        if (error instanceof InterchangeRevisionError) throw error;
        throw new InterchangeRevisionError(
          "INTERCHANGE_EVIDENCE_TAMPERED",
          `published FCPXML output is missing, symlinked, or unreadable: ${envelope.artifact.publishedPath}`,
          { revisionId, publishedPath: envelope.artifact.publishedPath },
          { cause: error },
        );
      }
      verifyBytesMatchArtifactRecord(publishedBytes, envelope.artifact, envelope.manifest.xmlVersion);
    }

    return { envelope, bytes };
  }

  private async readClaim(claimPath: string, expectedRevisionId: string): Promise<InterchangePublicationClaim> {
    let rawBytes: Uint8Array;
    try {
      rawBytes = await this.fs.readRegularNoFollow(claimPath, MAX_CLAIM_BYTES);
    } catch (error) {
      if (error instanceof InterchangeRevisionError) throw error;
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `claim cannot be safely read: ${claimPath}`, { revisionId: expectedRevisionId }, { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(UTF8_FATAL_DECODER.decode(rawBytes));
    } catch (error) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `claim JSON is corrupt: ${claimPath}`, { revisionId: expectedRevisionId }, { cause: error });
    }
    const record = asRecord(parsed);
    if (
      !record
      || record.schemaVersion !== 1
      || record.revisionId !== expectedRevisionId
      || typeof record.envelopeDigest !== "string" || !SHA256_PREFIXED_PATTERN.test(record.envelopeDigest)
      || typeof record.artifactDigest !== "string" || !SHA256_PREFIXED_PATTERN.test(record.artifactDigest)
      || typeof record.declaredXmlVersion !== "string" || !XML_VERSION_PATTERN.test(record.declaredXmlVersion)
      || typeof record.createdAt !== "string" || !isValidTimestamp(record.createdAt)
      || (record.publishedPath !== undefined && (typeof record.publishedPath !== "string" || !record.publishedPath.trim()))
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `claim structure is invalid: ${claimPath}`, { revisionId: expectedRevisionId });
    }
    const allowedKeys = record.publishedPath !== undefined
      ? "artifactDigest,createdAt,declaredXmlVersion,envelopeDigest,publishedPath,revisionId,schemaVersion"
      : "artifactDigest,createdAt,declaredXmlVersion,envelopeDigest,revisionId,schemaVersion";
    if (Object.keys(record).sort().join(",") !== allowedKeys) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `claim contains unexpected fields: ${claimPath}`, { revisionId: expectedRevisionId });
    }
    return record as unknown as InterchangePublicationClaim;
  }

  private async checkFileDigest(
    path: string,
    expectedDigest: string,
    maxBytes: number,
  ): Promise<{ exists: boolean; matches: boolean }> {
    try {
      const bytes = await this.fs.readRegularNoFollow(path, maxBytes);
      return { exists: true, matches: sha256Prefixed(bytes) === expectedDigest };
    } catch (error) {
      if (isFsCode(error, "ENOENT")) return { exists: false, matches: false };
      return { exists: true, matches: false };
    }
  }

  private async writeContentAddressedArtifact(destination: string, bytes: Uint8Array, expectedDigest: string): Promise<void> {
    const tempPath = join(dirname(destination), `.artifact-${randomUUID()}.tmp`);
    try {
      await this.fs.writeExclusiveAndSync(tempPath, bytes);
      try {
        await this.fs.link(tempPath, destination);
        await this.fs.syncDir(dirname(destination));
      } catch (error) {
        if (!isFsCode(error, "EEXIST")) throw error;
        const existing = await this.fs.readRegularNoFollow(destination, MAX_ARTIFACT_BYTES);
        if (sha256Prefixed(existing) !== expectedDigest) {
          throw new InterchangeRevisionError(
            "INTERCHANGE_EVIDENCE_TAMPERED",
            `existing content-addressed artifact is corrupt: ${destination}`,
            { expectedDigest },
          );
        }
      }
    } finally {
      await this.unlinkIgnoreMissing(tempPath);
    }
  }

  private async writeCreateOnlyFile(destination: string, bytes: Uint8Array): Promise<void> {
    const dir = dirname(destination);
    await this.fs.mkdir(dir, { recursive: true });
    const tempPath = join(dir, `.interchange-${randomUUID()}.tmp`);
    try {
      await this.fs.writeExclusiveAndSync(tempPath, bytes);
      await this.fs.link(tempPath, destination);
      await this.fs.syncDir(dir);
    } finally {
      await this.unlinkIgnoreMissing(tempPath);
    }
  }

  private async assertOutputPathSafeAndAbsent(
    outputPath: string,
    originalSources: readonly InterchangeOriginalSourceRecord[],
  ): Promise<void> {
    const lexicalOutput = resolve(outputPath);

    // Reject if final path component already exists (including broken symlink, file, or directory)
    try {
      await this.fs.lstat(lexicalOutput);
      throw new InterchangeRevisionError(
        "INTERCHANGE_OUTPUT_COLLISION",
        `create-only output destination already exists: ${lexicalOutput}`,
        { outputPath: lexicalOutput },
      );
    } catch (error) {
      if (error instanceof InterchangeRevisionError) throw error;
      if (!isFsCode(error, "ENOENT")) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_OUTPUT_COLLISION",
          `could not verify output destination safety: ${lexicalOutput}`,
          { outputPath: lexicalOutput },
          { cause: error },
        );
      }
    }

    const canonicalOutput = await this.canonicalizePath(lexicalOutput);
    const canonicalStore = await this.canonicalizePath(this.rootDir);

    if (isInsideDirectory(this.rootDir, lexicalOutput) || isInsideDirectory(canonicalStore, canonicalOutput)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_OUTPUT_COLLISION",
        `output path must not lie inside the interchange store state directory: ${lexicalOutput}`,
        { outputPath: lexicalOutput },
      );
    }

    for (const source of originalSources) {
      if (!source.identity.source) continue;
      const lexicalSource = resolve(source.identity.source);
      const canonicalSource = await this.canonicalizePath(lexicalSource);
      if (lexicalOutput === lexicalSource || canonicalOutput === canonicalSource) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_OUTPUT_COLLISION",
          `output path aliases a registered original source file: ${lexicalOutput}`,
          { outputPath: lexicalOutput, sourceMediaId: source.identity.mediaId },
        );
      }
    }
  }

  private async canonicalizePath(targetPath: string): Promise<string> {
    const absolute = resolve(targetPath);
    try {
      return await this.fs.realpath(absolute);
    } catch (error) {
      if (!isFsCode(error, "ENOENT")) throw error;
      const parent = dirname(absolute);
      if (parent === absolute) return absolute;
      return join(await this.canonicalizePath(parent), basename(absolute));
    }
  }

  private async ensureDirectories(): Promise<void> {
    await this.fs.mkdir(this.claimsDir(), { recursive: true });
    await this.fs.mkdir(this.artifactsDir(), { recursive: true });
    await this.fs.mkdir(this.revisionsDir(), { recursive: true });
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await this.fs.lstat(path);
      return true;
    } catch (error) {
      if (isFsCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  private async unlinkIgnoreMissing(path: string): Promise<void> {
    try {
      await this.fs.unlink(path);
    } catch (error) {
      if (!isFsCode(error, "ENOENT")) throw error;
    }
  }

  private claimsDir(): string {
    return join(this.rootDir, "claims");
  }

  private artifactsDir(): string {
    return join(this.rootDir, "artifacts");
  }

  private revisionsDir(): string {
    return join(this.rootDir, "revisions");
  }

  private claimPath(revisionId: string): string {
    return join(this.claimsDir(), `${revisionId}.claim.json`);
  }

  private envelopePath(revisionId: string): string {
    return join(this.revisionsDir(), `${revisionId}.json`);
  }

  private artifactPath(digest: string): string {
    if (!SHA256_PREFIXED_PATTERN.test(digest)) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `invalid artifact digest: ${digest}`);
    }
    return join(this.artifactsDir(), `${digest.slice("sha256:".length)}.fcpxml`);
  }
}

export class InMemoryInterchangeRevisionStore implements InterchangeRevisionStore {
  private readonly envelopes = new Map<string, InterchangeRevisionEnvelope>();
  private readonly artifacts = new Map<string, Uint8Array>();
  private readonly supportedXmlVersions: ReadonlySet<string>;

  public constructor(options: InMemoryInterchangeRevisionStoreOptions = {}) {
    const versions = options.supportedXmlVersions ?? INTERCHANGE_SUPPORTED_XML_VERSIONS;
    if (versions.length === 0 || !versions.every((v) => XML_VERSION_PATTERN.test(v))) {
      throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "supportedXmlVersions must contain valid XML version strings");
    }
    this.supportedXmlVersions = new Set(versions);
  }

  public async publish(request: PublishInterchangeRevisionRequest): Promise<StoredInterchangeRevision> {
    if (request.outputPath !== undefined) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_INVALID_INPUT",
        "InMemoryInterchangeRevisionStore does not write filesystem outputPath deliverables; use FileInterchangeRevisionStore",
      );
    }
    const prepared = await preparePublication(
      request,
      this.supportedXmlVersions,
      (id) => this.read(id),
    );
    if (this.envelopes.has(prepared.envelope.revisionId)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_REVISION_EXISTS",
        `interchange revision already exists: ${prepared.envelope.revisionId}`,
        { revisionId: prepared.envelope.revisionId },
      );
    }
    const existingArtifact = this.artifacts.get(prepared.envelope.artifact.digest);
    if (existingArtifact && sha256Prefixed(existingArtifact) !== prepared.envelope.artifact.digest) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", "existing in-memory artifact is corrupt");
    }
    this.artifacts.set(prepared.envelope.artifact.digest, Uint8Array.from(prepared.bytes));
    this.envelopes.set(prepared.envelope.revisionId, structuredClone(prepared.envelope));
    return {
      envelope: structuredClone(prepared.envelope),
      bytes: Uint8Array.from(prepared.bytes),
    };
  }

  public async read(
    revisionId: string,
    options: ReadInterchangeRevisionOptions = {},
  ): Promise<StoredInterchangeRevision> {
    validateRevisionId(revisionId);
    const stored = this.envelopes.get(revisionId);
    if (!stored) {
      throw new InterchangeRevisionError("INTERCHANGE_REVISION_NOT_FOUND", `interchange revision not found: ${revisionId}`, { revisionId });
    }
    const envelope = decodeInterchangeRevisionEnvelope(stored, { migrations: options.migrations });
    const bytes = this.artifacts.get(envelope.artifact.digest);
    if (!bytes) {
      throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", `missing bytes for revision: ${revisionId}`, { revisionId });
    }
    const clonedBytes = Uint8Array.from(bytes);
    verifyBytesMatchArtifactRecord(clonedBytes, envelope.artifact, envelope.manifest.xmlVersion);
    return { envelope, bytes: clonedBytes };
  }

  public async list(): Promise<InterchangeRevisionSummary[]> {
    return [...this.envelopes.keys()]
      .sort()
      .map((id) => toSummary(structuredClone(this.envelopes.get(id)!)));
  }

  public async inspectPublication(revisionId: string): Promise<InterchangePublicationInspection> {
    validateRevisionId(revisionId);
    const envelope = this.envelopes.get(revisionId);
    if (!envelope) {
      return {
        status: "not-found",
        revisionId,
        observed: { claimExists: false, envelopeExists: false, artifactExists: false },
      };
    }
    const bytes = this.artifacts.get(envelope.artifact.digest);
    const artifactMatches = bytes !== undefined && sha256Prefixed(bytes) === envelope.artifact.digest;
    return {
      status: artifactMatches ? "complete" : "corrupt",
      revisionId,
      observed: {
        claimExists: false,
        envelopeExists: true,
        envelopeValid: true,
        artifactExists: bytes !== undefined,
        artifactDigestMatches: artifactMatches,
      },
    };
  }

  public async listUncertainPublications(): Promise<InterchangePublicationInspection[]> {
    return [];
  }

  public async reconcilePublication(revisionId: string): Promise<InterchangePublicationReconciliation> {
    const revision = await this.read(revisionId);
    return { status: "already-complete", revision };
  }
}

async function preparePublication(
  request: PublishInterchangeRevisionRequest,
  supportedXmlVersions: ReadonlySet<string>,
  readExisting: (revisionId: string) => Promise<StoredInterchangeRevision>,
): Promise<{
  envelope: InterchangeRevisionEnvelope;
  bytes: Uint8Array;
  resolvedOutputPath?: string;
}> {
  if (!request || typeof request !== "object") {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "publish request is required");
  }
  validateRevisionId(request.revisionId);
  if (request.kind !== "framekit-artifact" && request.kind !== "external-export") {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", `invalid revision kind: ${String(request.kind)}`);
  }
  if (!isValidTimestamp(request.createdAt)) {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "createdAt must be a valid ISO timestamp");
  }
  if (!(request.bytes instanceof Uint8Array)) {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "bytes must be a Uint8Array");
  }

  // Copy exact bytes immediately so caller mutations during async checks cannot alter persisted data.
  const bytes = Uint8Array.from(request.bytes);
  const parsedXmlVersion = extractDeclaredFcpxmlVersion(bytes);
  if (!XML_VERSION_PATTERN.test(request.declaredXmlVersion)) {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", `invalid declaredXmlVersion: ${String(request.declaredXmlVersion)}`);
  }
  if (parsedXmlVersion !== request.declaredXmlVersion) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_MANIFEST_INCONSISTENT",
      `declaredXmlVersion "${request.declaredXmlVersion}" does not match root <fcpxml version="${parsedXmlVersion}"> in exact bytes`,
      { declaredXmlVersion: request.declaredXmlVersion, parsedXmlVersion },
    );
  }
  if (!supportedXmlVersions.has(parsedXmlVersion)) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_XML_VERSION_UNSUPPORTED",
      `unsupported FCPXML version: ${parsedXmlVersion}`,
      { declaredXmlVersion: parsedXmlVersion, supportedXmlVersions: [...supportedXmlVersions].sort() },
    );
  }

  const resolvedOutputPath = request.outputPath !== undefined ? resolve(request.outputPath) : undefined;
  if (request.outputPath !== undefined && (!typeof request.outputPath || !request.outputPath.trim())) {
    throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "outputPath must be a non-empty path when provided");
  }

  const project = structuredClone(request.project);
  const manifest = structuredClone(request.manifest);
  const approval = structuredClone(request.approval);
  const lineage = structuredClone(request.lineage);

  const artifact: InterchangeArtifactRecord = {
    format: "fcpxml",
    declaredXmlVersion: parsedXmlVersion,
    digest: sha256Prefixed(bytes),
    byteLength: bytes.byteLength,
    mediaType: "application/xml",
    ...(resolvedOutputPath !== undefined ? { publishedPath: resolvedOutputPath } : {}),
  };

  const unsignedEnvelope: Omit<InterchangeRevisionEnvelope, "envelopeDigest"> = {
    schemaVersion: INTERCHANGE_REVISION_SCHEMA_VERSION,
    revisionId: request.revisionId,
    kind: request.kind,
    createdAt: request.createdAt,
    artifact,
    project,
    approval,
    manifest,
    lineage,
  };
  const envelope: InterchangeRevisionEnvelope = {
    ...unsignedEnvelope,
    envelopeDigest: computeInterchangeEnvelopeDigest(unsignedEnvelope),
  };

  validateEnvelopeStructureAndDigests(envelope);
  await verifyLineageReferences(envelope, readExisting);
  await verifyUpstreamEvidence(envelope, request.verification);

  return { envelope, bytes, resolvedOutputPath };
}

async function verifyLineageReferences(
  envelope: InterchangeRevisionEnvelope,
  readExisting: (revisionId: string) => Promise<StoredInterchangeRevision>,
): Promise<void> {
  const { lineage } = envelope;
  if (lineage.parentRevisionId !== undefined) {
    let parent: StoredInterchangeRevision;
    try {
      parent = await readExisting(lineage.parentRevisionId);
    } catch (error) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        `parent interchange revision could not be verified: ${lineage.parentRevisionId}`,
        { parentRevisionId: lineage.parentRevisionId },
        { cause: error },
      );
    }
    if (
      parent.envelope.envelopeDigest !== lineage.parentEnvelopeDigest
      || parent.envelope.artifact.digest !== lineage.parentArtifactDigest
    ) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        `parent revision digest mismatch for ${lineage.parentRevisionId}`,
        {
          parentRevisionId: lineage.parentRevisionId,
          expectedEnvelopeDigest: lineage.parentEnvelopeDigest,
          actualEnvelopeDigest: parent.envelope.envelopeDigest,
          expectedArtifactDigest: lineage.parentArtifactDigest,
          actualArtifactDigest: parent.envelope.artifact.digest,
        },
      );
    }
  }

  if (lineage.externalSourceRevisionId !== undefined) {
    let external: StoredInterchangeRevision;
    try {
      external = await readExisting(lineage.externalSourceRevisionId);
    } catch (error) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        `external source interchange revision could not be verified: ${lineage.externalSourceRevisionId}`,
        { externalSourceRevisionId: lineage.externalSourceRevisionId },
        { cause: error },
      );
    }
    if (
      external.envelope.kind !== "external-export"
      || external.envelope.envelopeDigest !== lineage.externalSourceEnvelopeDigest
      || external.envelope.artifact.digest !== lineage.externalSourceArtifactDigest
    ) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        `external source revision digest or kind mismatch for ${lineage.externalSourceRevisionId}`,
        { externalSourceRevisionId: lineage.externalSourceRevisionId },
      );
    }
  }

  if (lineage.selectionRef !== undefined) {
    const validTargets = new Set<string>([
      envelope.artifact.digest,
      ...(lineage.externalSourceArtifactDigest ? [lineage.externalSourceArtifactDigest] : []),
      ...(lineage.parentArtifactDigest ? [lineage.parentArtifactDigest] : []),
    ]);
    if (!validTargets.has(lineage.selectionRef.targetArtifactDigest)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "selectionRef targetArtifactDigest does not match this revision or its declared lineage artifacts",
        { targetArtifactDigest: lineage.selectionRef.targetArtifactDigest },
      );
    }
  }
}

async function verifyUpstreamEvidence(
  envelope: InterchangeRevisionEnvelope,
  verification?: InterchangePublicationVerificationInput,
): Promise<void> {
  const { project, approval, manifest } = envelope;

  // 1. Existing versioned ProjectStore verification
  if (verification?.projectStore) {
    let currentProject;
    try {
      currentProject = await verification.projectStore.load();
    } catch (error) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "could not load current project from ProjectStore",
        undefined,
        { cause: error },
      );
    }
    const actualTimelineDigest = timelineIrDigest(currentProject.timeline);
    const actualBriefBindingDigest = createHash("sha256").update(JSON.stringify(currentProject.timeline)).digest("hex");
    if (
      currentProject.timeline.project.id !== project.projectId
      || currentProject.timeline.sequence.id !== project.sequenceId
      || !sameRevision(currentProject.timeline.revision, project.revision)
      || actualTimelineDigest !== project.timelineDigest
    ) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "project target, revision, or timeline digest does not match current ProjectStore state",
        {
          expectedRevision: project.revision,
          actualRevision: currentProject.timeline.revision,
          expectedTimelineDigest: project.timelineDigest,
          actualTimelineDigest,
        },
      );
    }
    if (
      approval.briefProjectBinding
      && approval.briefProjectBinding.timelineDigest !== actualBriefBindingDigest
      && approval.briefProjectBinding.timelineDigest !== actualTimelineDigest
    ) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "briefProjectBinding timelineDigest does not match current ProjectStore state",
      );
    }
  } else if (approval.boundary.projectIdentity === "store-verified" && verification !== undefined) {
    // Allow explicit caller construction without verification block in pure offline tests,
    // unless verification object was provided without projectStore.
  }

  // 2. Original source byte verification (reuses AnalysisSourceVerifier / verifyLocalMediaSource)
  if (verification?.verifySource) {
    for (const source of manifest.originalSources) {
      try {
        await verification.verifySource(structuredClone(source.identity));
      } catch (error) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_STALE_EVIDENCE",
          `original source verification failed for ${source.identity.mediaId}`,
          { mediaId: source.identity.mediaId, source: source.identity.source },
          { cause: error },
        );
      }
    }
  }

  // 3. #404 CreativeBriefStore verification
  if (verification?.briefStore && approval.acceptedBrief) {
    try {
      await assertCurrentAcceptedBrief(verification.briefStore, project.projectId, approval.acceptedBrief);
      if (approval.briefProjectBinding) {
        const storedBrief = await verification.briefStore.read(project.projectId);
        if (
          storedBrief.state !== "accepted"
          || !storedBrief.projectBinding
          || storedBrief.projectBinding.sequenceId !== approval.briefProjectBinding.sequenceId
          || storedBrief.projectBinding.timelineDigest !== approval.briefProjectBinding.timelineDigest
          || !sameRevision(storedBrief.projectBinding.revision, approval.briefProjectBinding.revision)
        ) {
          throw new Error("stored brief project binding does not match envelope");
        }
      }
    } catch (error) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "accepted creative brief is no longer current or does not match CreativeBriefStore",
        { projectId: project.projectId, briefId: approval.acceptedBrief.id },
        { cause: error },
      );
    }
  }

  // 4. #405 EditDecisionPlan digest and binding verification
  if (verification?.editDecisionPlan) {
    const plan = verification.editDecisionPlan;
    if (!hasValidEditDecisionPlanDigest(plan)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_EVIDENCE_TAMPERED",
        "supplied EditDecisionPlan failed digest integrity verification",
      );
    }
    if (!approval.editDecisionPlan) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_MANIFEST_INCONSISTENT",
        "editDecisionPlan verification input supplied without envelope approval.editDecisionPlan",
      );
    }
    if (
      plan.planDigest !== approval.editDecisionPlan.planDigest
      || plan.inputDigest !== approval.editDecisionPlan.inputDigest
      || plan.projectId !== project.projectId
      || plan.timelineId !== project.sequenceId
      || plan.occurrenceId !== approval.editDecisionPlan.occurrenceId
      || !sameRevision(plan.revision, approval.editDecisionPlan.revision)
      || !sameRevision(plan.revision, project.revision)
      || plan.acceptedBrief.id !== approval.editDecisionPlan.acceptedBrief.id
      || plan.acceptedBrief.version !== approval.editDecisionPlan.acceptedBrief.version
      || plan.acceptedBrief.digest !== approval.editDecisionPlan.acceptedBrief.digest
    ) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_STALE_EVIDENCE",
        "EditDecisionPlan does not match envelope project, revision, brief, or plan provenance",
      );
    }
  }

  // 5. #860 AnalysisRef immutable evidence verification
  if (verification?.analysis) {
    if (!verification.verifySource) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_INVALID_INPUT",
        "analysis evidence verification requires verification.verifySource",
      );
    }
    if (verification.analysis.contexts.length !== approval.analysisRefs.length) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_MANIFEST_INCONSISTENT",
        "analysis verification contexts count must match approval.analysisRefs count",
      );
    }
    for (let i = 0; i < approval.analysisRefs.length; i++) {
      const ref = approval.analysisRefs[i]!;
      const ctx = verification.analysis.contexts[i]!;
      const result = await verifyAnalysisEvidence(
        verification.analysis.artifacts,
        ref,
        ctx,
        verification.verifySource,
      );
      if (result.status !== "verified") {
        throw new InterchangeRevisionError(
          result.status === "unavailable" ? "INTERCHANGE_STALE_EVIDENCE" : "INTERCHANGE_EVIDENCE_TAMPERED",
          `pinned analysis evidence verification failed: ${result.reason}`,
          { index: i, artifactDigest: ref.artifactDigest, status: result.status },
        );
      }
    }
  }
}

function validateEnvelopeStructureAndDigests(envelope: InterchangeRevisionEnvelope): void {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope must be an object");
  }
  const expectedKeys = "approval,artifact,createdAt,envelopeDigest,kind,lineage,manifest,project,revisionId,schemaVersion";
  if (Object.keys(envelope).sort().join(",") !== expectedKeys) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "envelope has missing or unexpected top-level keys");
  }
  if (envelope.schemaVersion !== INTERCHANGE_REVISION_SCHEMA_VERSION) {
    throw new InterchangeRevisionError("INTERCHANGE_SCHEMA_UNSUPPORTED", `unsupported schemaVersion: ${String(envelope.schemaVersion)}`);
  }
  validateRevisionId(envelope.revisionId);
  if (envelope.kind !== "framekit-artifact" && envelope.kind !== "external-export") {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", `invalid kind: ${String(envelope.kind)}`);
  }
  if (!isValidTimestamp(envelope.createdAt)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "invalid createdAt timestamp");
  }

  validateArtifactRecord(envelope.artifact);
  validateProjectProvenance(envelope.project);
  validateApprovalProvenance(envelope.approval, envelope.project);
  validateSubsetManifest(envelope.manifest);
  validateLineageStructure(envelope.lineage);

  // Cross-field consistency
  if (envelope.manifest.xmlVersion !== envelope.artifact.declaredXmlVersion) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_MANIFEST_INCONSISTENT",
      `manifest xmlVersion "${envelope.manifest.xmlVersion}" differs from artifact declaredXmlVersion "${envelope.artifact.declaredXmlVersion}"`,
    );
  }
  if (envelope.kind === "framekit-artifact" && envelope.manifest.unsupportedFeatures.length > 0) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_MANIFEST_INCONSISTENT",
      "framekit-artifact revisions cannot declare unsupported features",
      { unsupportedFeatures: envelope.manifest.unsupportedFeatures },
    );
  }

  if (typeof envelope.envelopeDigest !== "string" || !SHA256_PREFIXED_PATTERN.test(envelope.envelopeDigest)) {
    throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", "envelopeDigest must be a valid sha256 digest");
  }
  const recomputedEnvelopeDigest = computeInterchangeEnvelopeDigest(envelope);
  if (recomputedEnvelopeDigest !== envelope.envelopeDigest) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_EVIDENCE_TAMPERED",
      "envelopeDigest does not match canonical envelope content",
      { expected: envelope.envelopeDigest, actual: recomputedEnvelopeDigest },
    );
  }
}

function validateArtifactRecord(artifact: InterchangeArtifactRecord): void {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact record is required");
  }
  const allowed = artifact.publishedPath !== undefined
    ? "byteLength,declaredXmlVersion,digest,format,mediaType,publishedPath"
    : "byteLength,declaredXmlVersion,digest,format,mediaType";
  if (Object.keys(artifact).sort().join(",") !== allowed) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact record has unexpected keys");
  }
  if (artifact.format !== "fcpxml" || artifact.mediaType !== "application/xml") {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact format must be fcpxml with mediaType application/xml");
  }
  if (typeof artifact.declaredXmlVersion !== "string" || !XML_VERSION_PATTERN.test(artifact.declaredXmlVersion)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact declaredXmlVersion is invalid");
  }
  if (typeof artifact.digest !== "string" || !SHA256_PREFIXED_PATTERN.test(artifact.digest)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact digest must be sha256:<64-hex>");
  }
  if (!Number.isSafeInteger(artifact.byteLength) || artifact.byteLength <= 0 || artifact.byteLength > MAX_ARTIFACT_BYTES) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact byteLength is invalid");
  }
  if (artifact.publishedPath !== undefined && (typeof artifact.publishedPath !== "string" || !artifact.publishedPath.trim())) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "artifact publishedPath must be non-empty when present");
  }
}

function validateProjectProvenance(project: InterchangeProjectProvenance): void {
  if (!project || typeof project !== "object" || Array.isArray(project)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "project provenance is required");
  }
  if (Object.keys(project).sort().join(",") !== "projectId,revision,sequenceId,timelineDigest") {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "project provenance has unexpected keys");
  }
  if (!nonEmptyString(project.projectId) || !nonEmptyString(project.sequenceId)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "projectId and sequenceId are required");
  }
  validateContextRevision(project.revision, "project.revision");
  if (typeof project.timelineDigest !== "string" || !SHA256_HEX_PATTERN.test(project.timelineDigest)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "project.timelineDigest must be a 64-hex SHA-256 digest");
  }
}

function validateApprovalProvenance(approval: InterchangeApprovalProvenance, project: InterchangeProjectProvenance): void {
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "approval provenance is required");
  }
  validateTrustBoundary(approval.boundary);

  if (approval.acceptedBrief !== undefined) {
    validateAcceptedBrief(approval.acceptedBrief);
  }
  if (approval.briefProjectBinding !== undefined) {
    if (!approval.acceptedBrief) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "briefProjectBinding requires acceptedBrief");
    }
    const binding = approval.briefProjectBinding;
    if (
      !binding || typeof binding !== "object" || Array.isArray(binding)
      || binding.sequenceId !== project.sequenceId
      || typeof binding.timelineDigest !== "string" || !SHA256_HEX_PATTERN.test(binding.timelineDigest)
      || !sameRevision(binding.revision, project.revision)
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "briefProjectBinding does not match project provenance");
    }
  }
  if (approval.editDecisionPlan !== undefined) {
    const plan = approval.editDecisionPlan;
    if (
      !plan || typeof plan !== "object" || Array.isArray(plan)
      || !SHA256_PREFIXED_PATTERN.test(plan.planDigest)
      || !SHA256_PREFIXED_PATTERN.test(plan.inputDigest)
      || !nonEmptyString(plan.occurrenceId)
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "editDecisionPlan provenance is invalid");
    }
    validateContextRevision(plan.revision, "approval.editDecisionPlan.revision");
    validateAcceptedBrief(plan.acceptedBrief);
    if (!sameRevision(plan.revision, project.revision)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "editDecisionPlan revision differs from project revision");
    }
    if (
      approval.acceptedBrief
      && (approval.acceptedBrief.id !== plan.acceptedBrief.id
        || approval.acceptedBrief.version !== plan.acceptedBrief.version
        || approval.acceptedBrief.digest !== plan.acceptedBrief.digest)
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "editDecisionPlan acceptedBrief differs from approval.acceptedBrief");
    }
  }
  if (!Array.isArray(approval.analysisRefs)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "approval.analysisRefs must be an array");
  }
  for (const ref of approval.analysisRefs) {
    if (
      !ref || typeof ref !== "object" || ref.schemaVersion !== 1
      || !["speech", "vad", "audio"].includes(ref.kind)
      || !SHA256_PREFIXED_PATTERN.test(ref.artifactDigest)
      || !ref.source || !nonEmptyString(ref.source.mediaId) || !nonEmptyString(ref.source.source)
      || !isValidSourceDigest(ref.source.sourceDigest)
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "approval.analysisRefs contains an invalid AnalysisRef");
    }
    validateContextRevision(ref.revision, "approval.analysisRefs[].revision");
    validateContextRevision(ref.analysisRevision, "approval.analysisRefs[].analysisRevision");
  }
  if (approval.explicitApproval !== undefined) {
    const explicit = approval.explicitApproval;
    if (
      !explicit || typeof explicit !== "object" || Array.isArray(explicit)
      || !["headless-rough-cut", "manual-delivery", "manual-round-trip-selection"].includes(explicit.kind)
      || !(SHA256_PREFIXED_PATTERN.test(explicit.approvalDigest) || SHA256_HEX_PATTERN.test(explicit.approvalDigest))
      || !isValidTimestamp(explicit.approvedAt)
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "explicitApproval provenance is invalid");
    }
    if (explicit.nativeExecutionAuthorized !== false) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_TRUST_BOUNDARY_VIOLATION",
        "explicitApproval.nativeExecutionAuthorized must be false",
      );
    }
  }
}

function validateTrustBoundary(boundary: InterchangeTrustBoundary): void {
  if (!boundary || typeof boundary !== "object" || Array.isArray(boundary)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "approval.boundary is required");
  }
  const expectedKeys = "analysisEvidence,briefApproval,editDecisionPlan,nativeExecutionAuthorized,nativeOccurrenceIdentity,nativeSourceIdentity,nativeTargetIdentity,projectIdentity,sourceBytes";
  if (Object.keys(boundary).sort().join(",") !== expectedKeys) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "approval.boundary has missing or unexpected fields");
  }
  if (!["store-verified", "caller-supplied-unverified"].includes(boundary.projectIdentity)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "invalid boundary.projectIdentity");
  }
  if (!["verified-local-bytes", "caller-asserted-unverified"].includes(boundary.sourceBytes)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "invalid boundary.sourceBytes");
  }
  if (!["store-verified", "caller-supplied-unverified", "not-applicable"].includes(boundary.briefApproval)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "invalid boundary.briefApproval");
  }
  if (!["digest-verified", "caller-supplied-unverified", "not-applicable"].includes(boundary.editDecisionPlan)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "invalid boundary.editDecisionPlan");
  }
  if (!["store-verified", "caller-supplied-unverified", "not-applicable"].includes(boundary.analysisEvidence)) {
    throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "invalid boundary.analysisEvidence");
  }
  if (
    boundary.nativeTargetIdentity !== "unverified"
    || boundary.nativeSourceIdentity !== "unverified"
    || boundary.nativeOccurrenceIdentity !== "unverified"
    || boundary.nativeExecutionAuthorized !== false
  ) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_TRUST_BOUNDARY_VIOLATION",
      "interchange envelopes cannot claim verified native identity or authorize native Final Cut execution",
    );
  }
}

function validateSubsetManifest(manifest: InterchangeSubsetManifest): void {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "manifest is required");
  }
  if (manifest.schemaVersion !== INTERCHANGE_SUBSET_MANIFEST_SCHEMA_VERSION) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `unsupported manifest schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  if (!nonEmptyString(manifest.subsetId) || !XML_VERSION_PATTERN.test(manifest.xmlVersion)) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "manifest subsetId and xmlVersion are required");
  }

  for (const [label, list] of [
    ["supportedFeatures", manifest.supportedFeatures],
    ["unsupportedFeatures", manifest.unsupportedFeatures],
    ["degradedFeatures", manifest.degradedFeatures],
  ] as const) {
    if (!Array.isArray(list) || !list.every(nonEmptyString) || new Set(list).size !== list.length) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `manifest.${label} must contain unique non-empty feature names`);
    }
  }
  const supportedSet = new Set(manifest.supportedFeatures);
  const unsupportedSet = new Set(manifest.unsupportedFeatures);
  const degradedSet = new Set(manifest.degradedFeatures);
  for (const feature of unsupportedSet) {
    if (supportedSet.has(feature) || degradedSet.has(feature)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `feature "${feature}" cannot appear in multiple coverage categories`);
    }
  }
  for (const feature of degradedSet) {
    if (supportedSet.has(feature)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `feature "${feature}" cannot be both supported and degraded`);
    }
  }

  if (manifest.targetDeclaration !== undefined) {
    if (
      !manifest.targetDeclaration || typeof manifest.targetDeclaration !== "object"
      || manifest.targetDeclaration.nativeTargetIdentity !== "unverified"
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_TRUST_BOUNDARY_VIOLATION", "targetDeclaration must mark nativeTargetIdentity as unverified");
    }
  }

  // 1. Document-local IDs
  if (!Array.isArray(manifest.documentLocalIds)) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "manifest.documentLocalIds must be an array");
  }
  const localIdsByKind = new Map<string, InterchangeDocumentLocalId>();
  const assetLocalIds = new Map<string, InterchangeDocumentLocalId>();
  const effectLocalIds = new Set<string>();
  const validElementKinds = new Set(["format", "asset", "effect", "media", "project", "event", "sequence"]);
  for (const item of manifest.documentLocalIds) {
    if (
      !item || typeof item !== "object"
      || !validElementKinds.has(item.elementKind)
      || !nonEmptyString(item.localId)
      || item.scope !== "document-local"
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "documentLocalIds entries must declare scope: document-local");
    }
    const compositeKey = `${item.elementKind}:${item.localId}`;
    if (localIdsByKind.has(compositeKey)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `duplicate document-local ID ${compositeKey}`);
    }
    localIdsByKind.set(compositeKey, item);
    if (item.elementKind === "asset") assetLocalIds.set(item.localId, item);
    if (item.elementKind === "effect") effectLocalIds.add(item.localId);
  }

  // 2. Original source identity (strictly separated from document-local IDs)
  if (!Array.isArray(manifest.originalSources)) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "manifest.originalSources must be an array");
  }
  const sourcesByMediaId = new Map<string, InterchangeOriginalSourceRecord>();
  const claimedAssetLocalIds = new Map<string, string>();
  for (const source of manifest.originalSources) {
    if (
      !source || typeof source !== "object" || !source.identity || typeof source.identity !== "object"
      || !nonEmptyString(source.identity.mediaId)
      || !nonEmptyString(source.identity.source)
      || !isValidSourceDigest(source.identity.sourceDigest)
      || !Array.isArray(source.documentLocalAssetIds)
      || source.documentLocalAssetIds.length === 0
      || !source.documentLocalAssetIds.every(nonEmptyString)
      || new Set(source.documentLocalAssetIds).size !== source.documentLocalAssetIds.length
      || !source.verification
      || !["verified-local-bytes", "caller-asserted-unverified"].includes(source.verification.status)
      || source.verification.nativeSourceIdentity !== "unverified"
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "invalid originalSources record");
    }
    if (sourcesByMediaId.has(source.identity.mediaId)) {
      const existing = sourcesByMediaId.get(source.identity.mediaId)!;
      if (!sameMediaSourceIdentity(existing.identity, source.identity)) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `conflicting duplicate mediaId ${source.identity.mediaId}`);
      }
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `duplicate originalSources entry for ${source.identity.mediaId}`);
    }
    sourcesByMediaId.set(source.identity.mediaId, source);
    for (const localAssetId of source.documentLocalAssetIds) {
      const declaredAsset = assetLocalIds.get(localAssetId);
      if (!declaredAsset) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_MANIFEST_INCONSISTENT",
          `original source ${source.identity.mediaId} references unknown document-local asset ID "${localAssetId}"`,
        );
      }
      if (declaredAsset.representationKind !== undefined && declaredAsset.representationKind !== "original-media") {
        throw new InterchangeRevisionError(
          "INTERCHANGE_MANIFEST_INCONSISTENT",
          `document-local asset "${localAssetId}" declares "${declaredAsset.representationKind}" and cannot be bound as original source media`,
        );
      }
      const previousOwner = claimedAssetLocalIds.get(localAssetId);
      if (previousOwner && previousOwner !== source.identity.mediaId) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_MANIFEST_INCONSISTENT",
          `document-local asset ID "${localAssetId}" is claimed by multiple original sources`,
        );
      }
      claimedAssetLocalIds.set(localAssetId, source.identity.mediaId);
    }
  }

  // 3. Occurrence identity (strictly separated from both document-local IDs and original sources)
  if (!Array.isArray(manifest.occurrences)) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "manifest.occurrences must be an array");
  }
  const occurrencesById = new Map<string, InterchangeOccurrenceIdentity>();
  for (const occurrence of manifest.occurrences) {
    if (
      !occurrence || typeof occurrence !== "object"
      || !nonEmptyString(occurrence.occurrenceId)
      || !["framekit-ir", "metadata-anchor", "explicit-selection"].includes(occurrence.identityOrigin)
      || !["video", "audio", "music", "title"].includes(occurrence.role)
      || !Number.isSafeInteger(occurrence.lane)
      || (occurrence.documentLocalOrdinal !== undefined && (!Number.isSafeInteger(occurrence.documentLocalOrdinal) || occurrence.documentLocalOrdinal < 0))
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "invalid occurrence identity record");
    }
    if (occurrencesById.has(occurrence.occurrenceId)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `duplicate occurrenceId "${occurrence.occurrenceId}"`);
    }
    validateRationalRange(occurrence.timelineRange, "occurrence.timelineRange");
    if (occurrence.sourceRange !== undefined) {
      validateRationalRange(occurrence.sourceRange, "occurrence.sourceRange");
    }
    if (occurrence.role === "title") {
      if (occurrence.originalSourceMediaId !== undefined || occurrence.documentLocalAssetId !== undefined) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "title occurrence must not bind media asset identity");
      }
      if (occurrence.documentLocalEffectId !== undefined && !effectLocalIds.has(occurrence.documentLocalEffectId)) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `title occurrence references unknown effect ID "${occurrence.documentLocalEffectId}"`);
      }
    } else {
      if (!nonEmptyString(occurrence.originalSourceMediaId) || !nonEmptyString(occurrence.documentLocalAssetId)) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `media occurrence "${occurrence.occurrenceId}" requires originalSourceMediaId and documentLocalAssetId`);
      }
      const source = sourcesByMediaId.get(occurrence.originalSourceMediaId);
      if (!source) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `occurrence "${occurrence.occurrenceId}" references unknown originalSourceMediaId "${occurrence.originalSourceMediaId}"`);
      }
      if (!source.documentLocalAssetIds.includes(occurrence.documentLocalAssetId)) {
        throw new InterchangeRevisionError(
          "INTERCHANGE_MANIFEST_INCONSISTENT",
          `occurrence "${occurrence.occurrenceId}" references documentLocalAssetId "${occurrence.documentLocalAssetId}" not bound to source "${occurrence.originalSourceMediaId}"`,
        );
      }
    }
    occurrencesById.set(occurrence.occurrenceId, occurrence);
  }

  // Validate attachment references and reject self-attachment or cycles
  for (const occurrence of manifest.occurrences) {
    if (occurrence.attachedToOccurrenceId === undefined) continue;
    if (!occurrencesById.has(occurrence.attachedToOccurrenceId)) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_MANIFEST_INCONSISTENT",
        `occurrence "${occurrence.occurrenceId}" attaches to unknown occurrence "${occurrence.attachedToOccurrenceId}"`,
      );
    }
    const seen = new Set<string>([occurrence.occurrenceId]);
    let parentId: string | undefined = occurrence.attachedToOccurrenceId;
    while (parentId !== undefined) {
      if (seen.has(parentId)) {
        throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `attachment cycle detected at occurrence "${occurrence.occurrenceId}"`);
      }
      seen.add(parentId);
      parentId = occurrencesById.get(parentId)?.attachedToOccurrenceId;
    }
  }

  // Verify manifestDigest integrity
  if (typeof manifest.manifestDigest !== "string" || !SHA256_PREFIXED_PATTERN.test(manifest.manifestDigest)) {
    throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", "manifestDigest must be a valid sha256 digest");
  }
  const { manifestDigest, ...manifestBody } = manifest;
  const recomputedManifestDigest = digestCanonical(manifestBody);
  if (recomputedManifestDigest !== manifestDigest) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_EVIDENCE_TAMPERED",
      "manifestDigest does not match canonical manifest content",
      { expected: manifestDigest, actual: recomputedManifestDigest },
    );
  }
}

function validateLineageStructure(lineage: InterchangeLineageReference): void {
  if (!lineage || typeof lineage !== "object" || Array.isArray(lineage)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "lineage object is required");
  }
  const hasParentId = lineage.parentRevisionId !== undefined;
  const hasParentEnv = lineage.parentEnvelopeDigest !== undefined;
  const hasParentArt = lineage.parentArtifactDigest !== undefined;
  if (hasParentId !== hasParentEnv || hasParentId !== hasParentArt) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_MANIFEST_INCONSISTENT",
      "parentRevisionId, parentEnvelopeDigest, and parentArtifactDigest must all be present together or omitted together",
    );
  }
  if (hasParentId) {
    validateRevisionId(lineage.parentRevisionId!);
    if (!SHA256_PREFIXED_PATTERN.test(lineage.parentEnvelopeDigest!) || !SHA256_PREFIXED_PATTERN.test(lineage.parentArtifactDigest!)) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "parent lineage digests must be sha256:<64-hex>");
    }
  }

  const hasExtId = lineage.externalSourceRevisionId !== undefined;
  const hasExtEnv = lineage.externalSourceEnvelopeDigest !== undefined;
  const hasExtArt = lineage.externalSourceArtifactDigest !== undefined;
  if (hasExtId !== hasExtEnv || hasExtId !== hasExtArt) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_MANIFEST_INCONSISTENT",
      "externalSourceRevisionId, externalSourceEnvelopeDigest, and externalSourceArtifactDigest must all be present together or omitted together",
    );
  }
  if (hasExtId) {
    validateRevisionId(lineage.externalSourceRevisionId!);
    if (!SHA256_PREFIXED_PATTERN.test(lineage.externalSourceEnvelopeDigest!) || !SHA256_PREFIXED_PATTERN.test(lineage.externalSourceArtifactDigest!)) {
      throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "external source lineage digests must be sha256:<64-hex>");
    }
  }

  if (lineage.selectionRef !== undefined) {
    validateSelectionReference(lineage.selectionRef);
  }
}

function validateSelectionReference(ref: InterchangeSelectionReference): void {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "selectionRef must be an object");
  }
  if (ref.schemaVersion !== INTERCHANGE_SELECTION_REF_SCHEMA_VERSION) {
    throw new InterchangeRevisionError("INTERCHANGE_SCHEMA_UNSUPPORTED", `unsupported selectionRef schemaVersion: ${String(ref.schemaVersion)}`);
  }
  if (!SHA256_PREFIXED_PATTERN.test(ref.targetArtifactDigest)) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "selectionRef.targetArtifactDigest must be sha256:<64-hex>");
  }
  if (!Array.isArray(ref.selections) || ref.selections.length === 0) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "selectionRef.selections must be non-empty");
  }
  const seenOccurrences = new Set<string>();
  const seenOrdinals = new Set<number>();
  for (const entry of ref.selections) {
    if (
      !entry || typeof entry !== "object"
      || !nonEmptyString(entry.occurrenceId)
      || !nonEmptyString(entry.originalSourceMediaId)
      || !isValidSourceDigest(entry.originalSourceDigest)
      || !nonEmptyString(entry.documentLocalAssetId)
      || !Number.isSafeInteger(entry.documentLocalOrdinal) || entry.documentLocalOrdinal < 0
    ) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", "selectionRef contains an invalid selection entry");
    }
    if (seenOccurrences.has(entry.occurrenceId)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `duplicate occurrenceId "${entry.occurrenceId}" in selectionRef`);
    }
    if (seenOrdinals.has(entry.documentLocalOrdinal)) {
      throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `duplicate documentLocalOrdinal ${entry.documentLocalOrdinal} in selectionRef`);
    }
    seenOccurrences.add(entry.occurrenceId);
    seenOrdinals.add(entry.documentLocalOrdinal);
    validateRationalRange(entry.sourceRange, "selectionRef.selections[].sourceRange");
  }

  if (typeof ref.selectionDigest !== "string" || !SHA256_PREFIXED_PATTERN.test(ref.selectionDigest)) {
    throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", "selectionDigest must be sha256:<64-hex>");
  }
  const { selectionDigest, ...body } = ref;
  const recomputed = digestCanonical(body);
  if (recomputed !== selectionDigest) {
    throw new InterchangeRevisionError("INTERCHANGE_EVIDENCE_TAMPERED", "selectionDigest does not match canonical selectionRef content");
  }
}

function verifyBytesMatchArtifactRecord(
  bytes: Uint8Array,
  artifact: InterchangeArtifactRecord,
  manifestXmlVersion: string,
): void {
  if (bytes.byteLength !== artifact.byteLength) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_EVIDENCE_TAMPERED",
      `artifact byteLength mismatch: expected ${artifact.byteLength}, observed ${bytes.byteLength}`,
      { expected: artifact.byteLength, observed: bytes.byteLength },
    );
  }
  const actualDigest = sha256Prefixed(bytes);
  if (actualDigest !== artifact.digest) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_EVIDENCE_TAMPERED",
      `artifact SHA-256 digest mismatch: expected ${artifact.digest}, observed ${actualDigest}`,
      { expected: artifact.digest, observed: actualDigest },
    );
  }
  const observedVersion = extractDeclaredFcpxmlVersion(bytes);
  if (observedVersion !== artifact.declaredXmlVersion || observedVersion !== manifestXmlVersion) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_EVIDENCE_TAMPERED",
      `artifact declared XML version "${observedVersion}" disagrees with envelope "${artifact.declaredXmlVersion}"`,
    );
  }
}

function validateRationalRange(
  range: { startTime: RationalTime; durationTime: RationalTime },
  label: string,
): void {
  if (!range || typeof range !== "object" || !range.startTime || !range.durationTime) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `${label} requires startTime and durationTime`);
  }
  try {
    const start = parseRational(range.startTime, "INTERCHANGE_MANIFEST_INCONSISTENT");
    const duration = parseRational(range.durationTime, "INTERCHANGE_MANIFEST_INCONSISTENT");
    if (start.value < 0n || duration.value <= 0n) {
      throw new Error("negative start or non-positive duration");
    }
  } catch (error) {
    throw new InterchangeRevisionError("INTERCHANGE_MANIFEST_INCONSISTENT", `${label} has invalid rational timing`, undefined, { cause: error });
  }
}

function validateContextRevision(revision: ContextRevision, label: string): void {
  if (
    !revision || typeof revision !== "object" || Array.isArray(revision)
    || !nonEmptyString(revision.id)
    || !Number.isSafeInteger(revision.sequence) || revision.sequence < 0
    || !isValidTimestamp(revision.timestamp)
  ) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", `${label} is invalid`);
  }
}

function validateAcceptedBrief(accepted: AcceptedCreativeBrief): void {
  if (
    !accepted || typeof accepted !== "object" || Array.isArray(accepted)
    || !nonEmptyString(accepted.id)
    || !Number.isSafeInteger(accepted.version) || accepted.version < 1
    || typeof accepted.digest !== "string" || !SHA256_HEX_PATTERN.test(accepted.digest)
  ) {
    throw new InterchangeRevisionError("INTERCHANGE_ENVELOPE_CORRUPT", "acceptedBrief provenance is invalid");
  }
}

function validateRevisionId(revisionId: unknown): asserts revisionId is string {
  if (typeof revisionId !== "string" || !REVISION_ID_PATTERN.test(revisionId)) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_INVALID_INPUT",
      `revisionId must match ${REVISION_ID_PATTERN.source}`,
      { revisionId: String(revisionId) },
    );
  }
}

function toSummary(envelope: InterchangeRevisionEnvelope): InterchangeRevisionSummary {
  return {
    revisionId: envelope.revisionId,
    kind: envelope.kind,
    createdAt: envelope.createdAt,
    declaredXmlVersion: envelope.artifact.declaredXmlVersion,
    artifactDigest: envelope.artifact.digest,
    envelopeDigest: envelope.envelopeDigest,
    projectId: envelope.project.projectId,
    sequenceId: envelope.project.sequenceId,
    ...(envelope.lineage.parentRevisionId !== undefined ? { parentRevisionId: envelope.lineage.parentRevisionId } : {}),
    ...(envelope.artifact.publishedPath !== undefined ? { publishedPath: envelope.artifact.publishedPath } : {}),
  };
}

function sameRevision(left: ContextRevision, right: ContextRevision): boolean {
  return left.id === right.id && left.sequence === right.sequence && left.timestamp === right.timestamp;
}

function isValidSourceDigest(value: unknown): value is string {
  return typeof value === "string" && (SHA256_HEX_PATTERN.test(value) || SHA256_PREFIXED_PATTERN.test(value));
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sha256Prefixed(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function digestCanonical(value: unknown): string {
  return sha256Prefixed(stableJson(value));
}

function stableJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", "envelope contains a non-finite number");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
  }
  throw new InterchangeRevisionError("INTERCHANGE_INVALID_INPUT", `envelope contains unsupported JSON value of type ${typeof value}`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isInsideDirectory(directory: string, targetPath: string): boolean {
  const rel = relative(directory, targetPath);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function isFsCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}
