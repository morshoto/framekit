import { createHash } from "node:crypto";
import { XMLBuilder, XMLParser } from "fast-xml-parser";

export const FCPXML_SUBSET_ID = "framekit-fcpxml-subset-v1" as const;
export const FCPXML_SUBSET_SUPPORTED_VERSIONS = Object.freeze(["1.11"] as const);
const BASIC_TITLE_EFFECT_UID = ".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti";

export const FCPXML_INTERCHANGE_SUBSET_SPEC = Object.freeze({
  subsetId: FCPXML_SUBSET_ID,
  supportedVersions: FCPXML_SUBSET_SUPPORTED_VERSIONS,
  supportedFeatures: Object.freeze([
    "primary-asset-clips",
    "rational-timing",
    "negative-audio-lanes",
    "parent-relative-attachment",
    "basic-editable-title-text",
    "declared-source-representations",
  ] as const),
  rejectedCategories: Object.freeze([
    "version-drift",
    "unsupported-story-elements",
    "unknown-effects",
    "retime-and-nesting",
    "unsafe-passthrough",
    "timing-loss",
    "audio-attachment-loss",
    "ambiguous-sources",
  ] as const),
  claimsGeneralLosslessness: false as const,
  claimsNativeEditability: false as const,
});

export type FcpxmlSubsetErrorCode =
  | "FCPXML_SUBSET_INVALID_XML"
  | "FCPXML_SUBSET_UNSUPPORTED_VERSION"
  | "FCPXML_SUBSET_UNSUPPORTED_ELEMENT"
  | "FCPXML_SUBSET_UNSUPPORTED_EFFECT"
  | "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING"
  | "FCPXML_SUBSET_UNSAFE_PASSTHROUGH"
  | "FCPXML_SUBSET_INVALID_TIMING"
  | "FCPXML_SUBSET_INVALID_ATTACHMENT"
  | "FCPXML_SUBSET_AMBIGUOUS_SOURCE"
  | "FCPXML_SUBSET_INVALID_EDIT";

export class FcpxmlSubsetError extends Error {
  public readonly code: FcpxmlSubsetErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(code: FcpxmlSubsetErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "FcpxmlSubsetError";
    this.code = code;
    this.details = details;
  }
}

export interface FcpxmlSubsetSourceRecord {
  id: string;
  name: string;
  src: string;
  normalizedUrl: string;
  representationKind: string;
  format?: string;
  start: string;
  duration: string;
  hasVideo: boolean;
  hasAudio: boolean;
}

export interface FcpxmlSubsetAttachedAudio {
  ref: string;
  name: string;
  lane: number;
  parentRelativeOffset: string;
  start: string;
  duration: string;
  role?: string;
  gainDb?: number;
  sourceUrl: string;
}

export interface FcpxmlSubsetAttachedTitle {
  ref: string;
  name: string;
  lane: number;
  parentRelativeOffset: string;
  start: string;
  duration: string;
  text: string;
  effectUid: string;
}

export interface FcpxmlSubsetPrimaryClip {
  ordinal: number;
  ref: string;
  name: string;
  offset: string;
  start: string;
  duration: string;
  enabled: boolean;
  sourceUrl: string;
  attachedAudio: FcpxmlSubsetAttachedAudio[];
  attachedTitles: FcpxmlSubsetAttachedTitle[];
}

export interface FcpxmlSubsetManifest {
  subsetId: typeof FCPXML_SUBSET_ID;
  fcpxmlVersion: string;
  xmlDigest: string;
  formats: Array<{ id: string; name?: string; frameDuration?: string; width?: string; height?: string }>;
  effects: Array<{ id: string; name?: string; uid: string }>;
  sources: FcpxmlSubsetSourceRecord[];
  event: { name: string; uid?: string };
  project: { name: string; uid?: string };
  sequence: { format: string; duration: string; tcStart: string; tcFormat?: string };
  primaryClips: FcpxmlSubsetPrimaryClip[];
}

export type FcpxmlSubsetEditOperation =
  | {
      kind: "update-title-text";
      parentOrdinal: number;
      titleIndex: number;
      text: string;
    }
  | {
      kind: "update-audio-gain";
      parentOrdinal: number;
      audioIndex: number;
      gainDb: number;
    }
  | {
      kind: "rename-primary-clip";
      parentOrdinal: number;
      name: string;
    };

export interface ApplyFcpxmlSubsetRevisionRequest {
  destination?: {
    projectName?: string;
    projectUid?: string;
  };
  edits?: FcpxmlSubsetEditOperation[];
}

export interface ApplyFcpxmlSubsetRevisionResult {
  xml: string;
  digest: string;
  beforeManifest: FcpxmlSubsetManifest;
  afterManifest: FcpxmlSubsetManifest;
}

export interface FcpxmlSubsetIrInteroperabilityReport {
  subsetId: typeof FCPXML_SUBSET_ID;
  canonicalAuthoredModel: "timeline-ir";
  claimsGeneralLosslessness: false;
  claimsNativeEditability: false;
  preservedInTimelineIr: string[];
  requiresXmlPreservingBoundary: string[];
  observedCounts: {
    primaryClips: number;
    negativeLaneAudioClips: number;
    basicTitles: number;
    declaredSources: number;
  };
}

type OrderedXmlNode = Record<string, unknown>;

interface RationalValue {
  numerator: bigint;
  denominator: bigint;
}

const RETIME_OR_NESTING_ELEMENTS = new Set(["timeMap", "conform-rate", "spine"]);
const UNSUPPORTED_STORY_ELEMENTS = new Set([
  "ref-clip",
  "mc-clip",
  "sync-clip",
  "audition",
  "live-drawing",
  "compound-clip",
  "clip",
  "video",
  "audio",
  "gap",
  "transition",
  "caption",
  "marker",
  "chapter-marker",
  "keyword",
]);
const UNSUPPORTED_EFFECT_ELEMENTS = new Set(["filter-video", "filter-audio", "filter-video-mask"]);

const ALLOWED_ATTRS = {
  fcpxml: new Set(["version"]),
  format: new Set(["id", "name", "frameDuration", "width", "height", "colorSpace"]),
  asset: new Set(["id", "name", "uid", "start", "duration", "hasVideo", "hasAudio", "format", "audioSources", "audioChannels", "audioRate"]),
  "media-rep": new Set(["kind", "sig", "src"]),
  effect: new Set(["id", "name", "uid"]),
  library: new Set(["location"]),
  event: new Set(["name", "uid"]),
  project: new Set(["name", "uid", "modDate"]),
  sequence: new Set(["format", "duration", "tcStart", "tcFormat", "audioLayout", "audioRate"]),
  primaryAssetClip: new Set(["ref", "offset", "name", "start", "duration", "format", "tcFormat", "enabled", "audioRole"]),
  attachedAudioClip: new Set(["ref", "lane", "offset", "name", "start", "duration", "audioRole", "format", "enabled"]),
  "adjust-volume": new Set(["amount"]),
  title: new Set(["ref", "lane", "offset", "name", "start", "duration", "enabled"]),
  "text-style": new Set(["ref", "font", "fontSize", "fontFace", "fontColor", "alignment", "lineSpacing", "bold", "italic"]),
  "text-style-def": new Set(["id"]),
} as const;

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: false,
});

const xmlBuilder = new XMLBuilder({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  format: true,
  indentBy: "  ",
  suppressEmptyNode: true,
});

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function getTagName(node: OrderedXmlNode): string | undefined {
  for (const key of Object.keys(node)) {
    if (key !== ":@" && key !== "#text" && key !== "?xml") {
      return key;
    }
  }
  return undefined;
}

function getChildren(node: OrderedXmlNode, tag: string): OrderedXmlNode[] {
  const value = node[tag];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}

function getElementChildren(node: OrderedXmlNode, tag: string): Array<{ tag: string; node: OrderedXmlNode }> {
  const result: Array<{ tag: string; node: OrderedXmlNode }> = [];
  for (const child of getChildren(node, tag)) {
    const childTag = getTagName(child);
    if (childTag) result.push({ tag: childTag, node: child });
  }
  return result;
}

function getAttrs(node: OrderedXmlNode): Record<string, string> {
  const raw = (node[":@"] ?? {}) as Record<string, unknown>;
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("@_") && value !== undefined) {
      attrs[key.slice(2)] = String(value);
    }
  }
  return attrs;
}

function setAttr(node: OrderedXmlNode, name: string, value: string): void {
  if (!node[":@"] || typeof node[":@"] !== "object") {
    node[":@"] = {};
  }
  (node[":@"] as Record<string, string>)[`@_${name}`] = value;
}

function assertAllowedAttrs(element: string, attrs: Record<string, string>, allowed: ReadonlySet<string>): void {
  for (const attrName of Object.keys(attrs)) {
    if (!allowed.has(attrName)) {
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
        `attribute "${attrName}" on <${element}> is outside the supported interchange subset`,
        { element, attribute: attrName },
      );
    }
  }
}

function parseRationalTime(raw: string | undefined, field: string, { allowZero = true } = {}): RationalValue {
  if (!raw || typeof raw !== "string") {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_TIMING", `missing rational time for ${field}`, { field });
  }
  const match = raw.match(/^(-?\d+)(?:\/(\d+))?s$/);
  if (!match) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_TIMING", `invalid rational time "${raw}" for ${field}`, {
      field,
      value: raw,
    });
  }
  const numerator = BigInt(match[1]!);
  const denominator = match[2] ? BigInt(match[2]) : 1n;
  if (denominator <= 0n) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_TIMING", `non-positive denominator in "${raw}" for ${field}`, {
      field,
      value: raw,
    });
  }
  if (numerator < 0n || (!allowZero && numerator === 0n)) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_TIMING", `invalid duration/time "${raw}" for ${field}`, {
      field,
      value: raw,
    });
  }
  return { numerator, denominator };
}

function compareRational(left: RationalValue, right: RationalValue): number {
  const lhs = left.numerator * right.denominator;
  const rhs = right.numerator * left.denominator;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

function addRational(left: RationalValue, right: RationalValue): RationalValue {
  return {
    numerator: left.numerator * right.denominator + right.numerator * left.denominator,
    denominator: left.denominator * right.denominator,
  };
}

function normalizeFileUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "file:") {
      const decodedPath = decodeURIComponent(parsed.pathname).replace(/\/{2,}/g, "/");
      return `file://${decodedPath}`;
    }
    return parsed.toString();
  } catch {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_AMBIGUOUS_SOURCE", `invalid source URL "${rawUrl}"`, { url: rawUrl });
  }
}

function parseGainDb(raw: string | undefined): number {
  if (!raw) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSAFE_PASSTHROUGH", "missing adjust-volume amount attribute");
  }
  const match = raw.match(/^(-?\d+(?:\.\d+)?)dB$/);
  if (!match) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSAFE_PASSTHROUGH", `invalid adjust-volume amount "${raw}"`, {
      amount: raw,
    });
  }
  return Number(match[1]);
}

function extractTextContent(node: OrderedXmlNode, tag: string): string {
  const parts: string[] = [];
  for (const child of getChildren(node, tag)) {
    if (typeof child["#text"] === "string") {
      parts.push(child["#text"]);
    }
  }
  return parts.join("");
}

function parseAndInspectSubset(xml: string): {
  tree: OrderedXmlNode[];
  manifest: FcpxmlSubsetManifest;
  projectNode: OrderedXmlNode;
  primaryClipNodes: Array<{
    node: OrderedXmlNode;
    attachedAudioNodes: OrderedXmlNode[];
    attachedTitleNodes: OrderedXmlNode[];
  }>;
} {
  let parsed: OrderedXmlNode[];
  try {
    parsed = xmlParser.parse(xml) as OrderedXmlNode[];
  } catch (error) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", `failed to parse FCPXML: ${String(error)}`);
  }

  const fcpxmlNode = parsed.find((node) => getTagName(node) === "fcpxml");
  if (!fcpxmlNode) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "missing root <fcpxml> element");
  }

  const fcpxmlAttrs = getAttrs(fcpxmlNode);
  assertAllowedAttrs("fcpxml", fcpxmlAttrs, ALLOWED_ATTRS.fcpxml);
  const version = fcpxmlAttrs.version;
  if (!version || !(FCPXML_SUBSET_SUPPORTED_VERSIONS as readonly string[]).includes(version)) {
    throw new FcpxmlSubsetError(
      "FCPXML_SUBSET_UNSUPPORTED_VERSION",
      `FCPXML version "${version ?? ""}" is outside supported subset versions (${FCPXML_SUBSET_SUPPORTED_VERSIONS.join(", ")})`,
      { version },
    );
  }

  const rootChildren = getElementChildren(fcpxmlNode, "fcpxml");
  let resourcesNode: OrderedXmlNode | undefined;
  let libraryNode: OrderedXmlNode | undefined;
  for (const child of rootChildren) {
    if (child.tag === "resources") resourcesNode = child.node;
    else if (child.tag === "library") libraryNode = child.node;
    else {
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_UNSUPPORTED_ELEMENT",
        `unsupported root child <${child.tag}> inside <fcpxml>`,
        { element: child.tag },
      );
    }
  }
  if (!resourcesNode || !libraryNode) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "FCPXML must contain both <resources> and <library>");
  }

  const formats: FcpxmlSubsetManifest["formats"] = [];
  const formatIds = new Set<string>();
  const effects: FcpxmlSubsetManifest["effects"] = [];
  const effectById = new Map<string, { id: string; name?: string; uid: string }>();
  const sources: FcpxmlSubsetSourceRecord[] = [];
  const sourceById = new Map<string, FcpxmlSubsetSourceRecord>();
  const seenNormalizedUrls = new Map<string, string>();

  for (const resChild of getElementChildren(resourcesNode, "resources")) {
    if (resChild.tag === "format") {
      const attrs = getAttrs(resChild.node);
      assertAllowedAttrs("format", attrs, ALLOWED_ATTRS.format);
      if (!attrs.id) throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "<format> is missing id");
      if (attrs.frameDuration) parseRationalTime(attrs.frameDuration, `format[${attrs.id}].frameDuration`, { allowZero: false });
      formatIds.add(attrs.id);
      formats.push({
        id: attrs.id,
        ...(attrs.name ? { name: attrs.name } : {}),
        ...(attrs.frameDuration ? { frameDuration: attrs.frameDuration } : {}),
        ...(attrs.width ? { width: attrs.width } : {}),
        ...(attrs.height ? { height: attrs.height } : {}),
      });
    } else if (resChild.tag === "effect") {
      const attrs = getAttrs(resChild.node);
      assertAllowedAttrs("effect", attrs, ALLOWED_ATTRS.effect);
      if (!attrs.id || !attrs.uid) {
        throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSUPPORTED_EFFECT", "<effect> must declare id and uid");
      }
      if (attrs.uid !== BASIC_TITLE_EFFECT_UID) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
          `unsupported effect uid "${attrs.uid}"; only Basic Title is supported in ${FCPXML_SUBSET_ID}`,
          { effectId: attrs.id, uid: attrs.uid },
        );
      }
      const effectRecord = { id: attrs.id, ...(attrs.name ? { name: attrs.name } : {}), uid: attrs.uid };
      effects.push(effectRecord);
      effectById.set(attrs.id, effectRecord);
    } else if (resChild.tag === "asset") {
      const attrs = getAttrs(resChild.node);
      assertAllowedAttrs("asset", attrs, ALLOWED_ATTRS.asset);
      if (!attrs.id) throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "<asset> is missing id");
      parseRationalTime(attrs.start ?? "0s", `asset[${attrs.id}].start`, { allowZero: true });
      parseRationalTime(attrs.duration, `asset[${attrs.id}].duration`, { allowZero: false });

      const assetChildren = getElementChildren(resChild.node, "asset");
      const mediaReps = assetChildren.filter((child) => child.tag === "media-rep");
      const unexpectedChildren = assetChildren.filter((child) => child.tag !== "media-rep");
      if (unexpectedChildren.length > 0) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
          `unsupported child <${unexpectedChildren[0]!.tag}> inside <asset id="${attrs.id}">`,
          { element: unexpectedChildren[0]!.tag },
        );
      }
      if (mediaReps.length !== 1) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_AMBIGUOUS_SOURCE",
          `<asset id="${attrs.id}"> must declare exactly one <media-rep>`,
          { assetId: attrs.id },
        );
      }
      const repAttrs = getAttrs(mediaReps[0]!.node);
      assertAllowedAttrs("media-rep", repAttrs, ALLOWED_ATTRS["media-rep"]);
      if (!repAttrs.kind || !repAttrs.src) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_AMBIGUOUS_SOURCE",
          `<asset id="${attrs.id}"> <media-rep> must declare kind and src`,
          { assetId: attrs.id },
        );
      }
      const normalizedUrl = normalizeFileUrl(repAttrs.src);
      const existingAssetId = seenNormalizedUrls.get(normalizedUrl);
      if (existingAssetId && existingAssetId !== attrs.id) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_AMBIGUOUS_SOURCE",
          `duplicate source URL "${repAttrs.src}" referenced by distinct asset IDs "${existingAssetId}" and "${attrs.id}"`,
          { assetId: attrs.id, existingAssetId, normalizedUrl },
        );
      }
      seenNormalizedUrls.set(normalizedUrl, attrs.id);

      const sourceRecord: FcpxmlSubsetSourceRecord = {
        id: attrs.id,
        name: attrs.name ?? attrs.id,
        src: repAttrs.src,
        normalizedUrl,
        representationKind: repAttrs.kind,
        ...(attrs.format ? { format: attrs.format } : {}),
        start: attrs.start ?? "0s",
        duration: attrs.duration!,
        hasVideo: attrs.hasVideo === "1",
        hasAudio: attrs.hasAudio === "1",
      };
      sources.push(sourceRecord);
      sourceById.set(attrs.id, sourceRecord);
    } else {
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_UNSUPPORTED_ELEMENT",
        `unsupported resource element <${resChild.tag}>`,
        { element: resChild.tag },
      );
    }
  }

  assertAllowedAttrs("library", getAttrs(libraryNode), ALLOWED_ATTRS.library);
  const libraryEvents = getElementChildren(libraryNode, "library");
  if (libraryEvents.length !== 1 || libraryEvents[0]!.tag !== "event") {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "<library> must contain exactly one <event>");
  }
  const eventNode = libraryEvents[0]!.node;
  const eventAttrs = getAttrs(eventNode);
  assertAllowedAttrs("event", eventAttrs, ALLOWED_ATTRS.event);

  const eventProjects = getElementChildren(eventNode, "event");
  if (eventProjects.length !== 1 || eventProjects[0]!.tag !== "project") {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "<event> must contain exactly one <project>");
  }
  const projectNode = eventProjects[0]!.node;
  const projectAttrs = getAttrs(projectNode);
  assertAllowedAttrs("project", projectAttrs, ALLOWED_ATTRS.project);

  const projectSequences = getElementChildren(projectNode, "project");
  if (projectSequences.length !== 1 || projectSequences[0]!.tag !== "sequence") {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", "<project> must contain exactly one <sequence>");
  }
  const sequenceNode = projectSequences[0]!.node;
  const sequenceAttrs = getAttrs(sequenceNode);
  assertAllowedAttrs("sequence", sequenceAttrs, ALLOWED_ATTRS.sequence);
  if (!sequenceAttrs.format || !formatIds.has(sequenceAttrs.format)) {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_XML", `<sequence> references unknown format "${sequenceAttrs.format ?? ""}"`);
  }
  parseRationalTime(sequenceAttrs.duration, "sequence.duration", { allowZero: false });
  parseRationalTime(sequenceAttrs.tcStart ?? "0s", "sequence.tcStart", { allowZero: true });

  const sequenceChildren = getElementChildren(sequenceNode, "sequence");
  if (sequenceChildren.length !== 1 || sequenceChildren[0]!.tag !== "spine") {
    throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSUPPORTED_ELEMENT", "<sequence> must contain exactly one <spine>");
  }
  const spineNode = sequenceChildren[0]!.node;
  const spineChildren = getElementChildren(spineNode, "spine");

  const primaryClips: FcpxmlSubsetPrimaryClip[] = [];
  const primaryClipNodes: Array<{
    node: OrderedXmlNode;
    attachedAudioNodes: OrderedXmlNode[];
    attachedTitleNodes: OrderedXmlNode[];
  }> = [];

  for (let ordinal = 0; ordinal < spineChildren.length; ordinal += 1) {
    const child = spineChildren[ordinal]!;
    if (child.tag !== "asset-clip") {
      if (RETIME_OR_NESTING_ELEMENTS.has(child.tag)) {
        throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING", `nested <${child.tag}> is unsupported`);
      }
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_UNSUPPORTED_ELEMENT",
        `unsupported primary spine element <${child.tag}>; only <asset-clip> is supported`,
        { element: child.tag },
      );
    }

    const clipAttrs = getAttrs(child.node);
    assertAllowedAttrs("asset-clip", clipAttrs, ALLOWED_ATTRS.primaryAssetClip);
    const source = clipAttrs.ref ? sourceById.get(clipAttrs.ref) : undefined;
    if (!source) {
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_AMBIGUOUS_SOURCE",
        `primary <asset-clip> references unknown asset "${clipAttrs.ref ?? ""}"`,
        { ordinal, ref: clipAttrs.ref },
      );
    }

    parseRationalTime(clipAttrs.offset, `primaryClip[${ordinal}].offset`, { allowZero: true });
    const parentStart = parseRationalTime(clipAttrs.start ?? "0s", `primaryClip[${ordinal}].start`, { allowZero: true });
    const parentDuration = parseRationalTime(clipAttrs.duration, `primaryClip[${ordinal}].duration`, { allowZero: false });
    const parentEnd = addRational(parentStart, parentDuration);

    const attachedAudio: FcpxmlSubsetAttachedAudio[] = [];
    const attachedTitles: FcpxmlSubsetAttachedTitle[] = [];
    const attachedAudioNodes: OrderedXmlNode[] = [];
    const attachedTitleNodes: OrderedXmlNode[] = [];

    for (const attached of getElementChildren(child.node, "asset-clip")) {
      if (RETIME_OR_NESTING_ELEMENTS.has(attached.tag)) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING",
          `retime/nesting element <${attached.tag}> is unsupported inside <asset-clip>`,
          { element: attached.tag, ordinal },
        );
      }
      if (UNSUPPORTED_EFFECT_ELEMENTS.has(attached.tag)) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
          `effect element <${attached.tag}> is unsupported inside <asset-clip>`,
          { element: attached.tag, ordinal },
        );
      }
      if (UNSUPPORTED_STORY_ELEMENTS.has(attached.tag)) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSUPPORTED_ELEMENT",
          `unsupported attached story element <${attached.tag}>`,
          { element: attached.tag, ordinal },
        );
      }

      if (attached.tag === "asset-clip") {
        const audioAttrs = getAttrs(attached.node);
        assertAllowedAttrs("asset-clip", audioAttrs, ALLOWED_ATTRS.attachedAudioClip);
        const laneNum = audioAttrs.lane ? Number(audioAttrs.lane) : NaN;
        if (!Number.isInteger(laneNum) || laneNum >= 0) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_INVALID_ATTACHMENT",
            `attached audio <asset-clip> must declare a negative integer lane, got "${audioAttrs.lane ?? ""}"`,
            { ordinal, lane: audioAttrs.lane },
          );
        }
        const audioSource = audioAttrs.ref ? sourceById.get(audioAttrs.ref) : undefined;
        if (!audioSource || !audioSource.hasAudio) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_INVALID_ATTACHMENT",
            `attached negative-lane <asset-clip> must reference a declared audio asset, got "${audioAttrs.ref ?? ""}"`,
            { ordinal, ref: audioAttrs.ref },
          );
        }

        const relOffset = parseRationalTime(audioAttrs.offset, `attachedAudio[${ordinal}].offset`, { allowZero: true });
        if (compareRational(relOffset, parentStart) < 0 || compareRational(relOffset, parentEnd) > 0) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_INVALID_ATTACHMENT",
            `attached audio parent-relative offset "${audioAttrs.offset}" is outside parent clip range [${clipAttrs.start ?? "0s"}, end]`,
            { ordinal, offset: audioAttrs.offset },
          );
        }
        parseRationalTime(audioAttrs.start ?? "0s", `attachedAudio[${ordinal}].start`, { allowZero: true });
        parseRationalTime(audioAttrs.duration, `attachedAudio[${ordinal}].duration`, { allowZero: false });

        let gainDb: number | undefined;
        for (const audioChild of getElementChildren(attached.node, "asset-clip")) {
          if (RETIME_OR_NESTING_ELEMENTS.has(audioChild.tag)) {
            throw new FcpxmlSubsetError(
              "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING",
              `retime/nesting element <${audioChild.tag}> is unsupported inside attached audio`,
              { element: audioChild.tag },
            );
          }
          if (UNSUPPORTED_EFFECT_ELEMENTS.has(audioChild.tag)) {
            throw new FcpxmlSubsetError(
              "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
              `effect element <${audioChild.tag}> is unsupported inside attached audio`,
              { element: audioChild.tag },
            );
          }
          if (audioChild.tag === "adjust-volume") {
            const volAttrs = getAttrs(audioChild.node);
            assertAllowedAttrs("adjust-volume", volAttrs, ALLOWED_ATTRS["adjust-volume"]);
            gainDb = parseGainDb(volAttrs.amount);
          } else {
            throw new FcpxmlSubsetError(
              "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
              `unsupported child <${audioChild.tag}> inside attached audio <asset-clip>`,
              { element: audioChild.tag },
            );
          }
        }

        attachedAudio.push({
          ref: audioAttrs.ref!,
          name: audioAttrs.name ?? audioSource.name,
          lane: laneNum,
          parentRelativeOffset: audioAttrs.offset!,
          start: audioAttrs.start ?? "0s",
          duration: audioAttrs.duration!,
          ...(audioAttrs.audioRole ? { role: audioAttrs.audioRole } : {}),
          ...(gainDb !== undefined ? { gainDb } : {}),
          sourceUrl: audioSource.src,
        });
        attachedAudioNodes.push(attached.node);
      } else if (attached.tag === "title") {
        const titleAttrs = getAttrs(attached.node);
        assertAllowedAttrs("title", titleAttrs, ALLOWED_ATTRS.title);
        const effect = titleAttrs.ref ? effectById.get(titleAttrs.ref) : undefined;
        if (!effect || effect.uid !== BASIC_TITLE_EFFECT_UID) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
            `<title> must reference the supported Basic Title effect, got "${titleAttrs.ref ?? ""}"`,
            { ordinal, ref: titleAttrs.ref },
          );
        }
        const laneNum = titleAttrs.lane ? Number(titleAttrs.lane) : NaN;
        if (!Number.isInteger(laneNum) || laneNum <= 0) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_INVALID_ATTACHMENT",
            `<title> must declare a positive integer lane, got "${titleAttrs.lane ?? ""}"`,
            { ordinal, lane: titleAttrs.lane },
          );
        }
        const relOffset = parseRationalTime(titleAttrs.offset, `attachedTitle[${ordinal}].offset`, { allowZero: true });
        if (compareRational(relOffset, parentStart) < 0 || compareRational(relOffset, parentEnd) > 0) {
          throw new FcpxmlSubsetError(
            "FCPXML_SUBSET_INVALID_ATTACHMENT",
            `attached title parent-relative offset "${titleAttrs.offset}" is outside parent clip range`,
            { ordinal, offset: titleAttrs.offset },
          );
        }
        parseRationalTime(titleAttrs.start ?? "0s", `attachedTitle[${ordinal}].start`, { allowZero: true });
        parseRationalTime(titleAttrs.duration, `attachedTitle[${ordinal}].duration`, { allowZero: false });

        let titleText: string | undefined;
        for (const titleChild of getElementChildren(attached.node, "title")) {
          if (titleChild.tag === "text") {
            const textStyles = getElementChildren(titleChild.node, "text");
            if (textStyles.length !== 1 || textStyles[0]!.tag !== "text-style") {
              throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSAFE_PASSTHROUGH", "<text> must contain a single <text-style>");
            }
            assertAllowedAttrs("text-style", getAttrs(textStyles[0]!.node), ALLOWED_ATTRS["text-style"]);
            titleText = extractTextContent(textStyles[0]!.node, "text-style");
          } else if (titleChild.tag === "text-style-def") {
            assertAllowedAttrs("text-style-def", getAttrs(titleChild.node), ALLOWED_ATTRS["text-style-def"]);
            for (const defChild of getElementChildren(titleChild.node, "text-style-def")) {
              if (defChild.tag !== "text-style") {
                throw new FcpxmlSubsetError(
                  "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
                  `unsupported child <${defChild.tag}> inside <text-style-def>`,
                );
              }
              assertAllowedAttrs("text-style", getAttrs(defChild.node), ALLOWED_ATTRS["text-style"]);
            }
          } else if (UNSUPPORTED_EFFECT_ELEMENTS.has(titleChild.tag)) {
            throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSUPPORTED_EFFECT", `effect <${titleChild.tag}> is unsupported inside <title>`);
          } else if (RETIME_OR_NESTING_ELEMENTS.has(titleChild.tag)) {
            throw new FcpxmlSubsetError(
              "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING",
              `retime/nesting <${titleChild.tag}> is unsupported inside <title>`,
            );
          } else {
            throw new FcpxmlSubsetError(
              "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
              `unsupported child <${titleChild.tag}> inside <title>`,
              { element: titleChild.tag },
            );
          }
        }
        if (titleText === undefined) {
          throw new FcpxmlSubsetError("FCPXML_SUBSET_UNSAFE_PASSTHROUGH", "<title> is missing editable <text><text-style>");
        }

        attachedTitles.push({
          ref: titleAttrs.ref!,
          name: titleAttrs.name ?? "Basic Title",
          lane: laneNum,
          parentRelativeOffset: titleAttrs.offset!,
          start: titleAttrs.start ?? "0s",
          duration: titleAttrs.duration!,
          text: titleText,
          effectUid: effect.uid,
        });
        attachedTitleNodes.push(attached.node);
      } else {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
          `unsupported child <${attached.tag}> inside primary <asset-clip>`,
          { element: attached.tag, ordinal },
        );
      }
    }

    primaryClips.push({
      ordinal,
      ref: clipAttrs.ref!,
      name: clipAttrs.name ?? source.name,
      offset: clipAttrs.offset!,
      start: clipAttrs.start ?? "0s",
      duration: clipAttrs.duration!,
      enabled: clipAttrs.enabled !== "0",
      sourceUrl: source.src,
      attachedAudio,
      attachedTitles,
    });
    primaryClipNodes.push({
      node: child.node,
      attachedAudioNodes,
      attachedTitleNodes,
    });
  }

  return {
    tree: parsed,
    projectNode,
    primaryClipNodes,
    manifest: {
      subsetId: FCPXML_SUBSET_ID,
      fcpxmlVersion: version,
      xmlDigest: sha256(xml),
      formats,
      effects,
      sources,
      event: { name: eventAttrs.name ?? "", ...(eventAttrs.uid ? { uid: eventAttrs.uid } : {}) },
      project: { name: projectAttrs.name ?? "", ...(projectAttrs.uid ? { uid: projectAttrs.uid } : {}) },
      sequence: {
        format: sequenceAttrs.format,
        duration: sequenceAttrs.duration!,
        tcStart: sequenceAttrs.tcStart ?? "0s",
        ...(sequenceAttrs.tcFormat ? { tcFormat: sequenceAttrs.tcFormat } : {}),
      },
      primaryClips,
    },
  };
}

export function validateFcpxmlSubset(xml: string): FcpxmlSubsetManifest {
  return parseAndInspectSubset(xml).manifest;
}

export function extractFcpxmlSubsetManifest(xml: string): FcpxmlSubsetManifest {
  return parseAndInspectSubset(xml).manifest;
}

export function applyFcpxmlSubsetRevision(
  xml: string,
  request: ApplyFcpxmlSubsetRevisionRequest,
): ApplyFcpxmlSubsetRevisionResult {
  const inspected = parseAndInspectSubset(xml);
  const beforeManifest = inspected.manifest;

  if (request.destination?.projectName !== undefined) {
    setAttr(inspected.projectNode, "name", request.destination.projectName);
  }
  if (request.destination?.projectUid !== undefined) {
    setAttr(inspected.projectNode, "uid", request.destination.projectUid);
  }

  for (const edit of request.edits ?? []) {
    const parent = inspected.primaryClipNodes[edit.parentOrdinal];
    if (!parent) {
      throw new FcpxmlSubsetError(
        "FCPXML_SUBSET_INVALID_EDIT",
        `primary clip ordinal ${edit.parentOrdinal} does not exist`,
        { edit },
      );
    }

    if (edit.kind === "rename-primary-clip") {
      setAttr(parent.node, "name", edit.name);
    } else if (edit.kind === "update-title-text") {
      const titleNode = parent.attachedTitleNodes[edit.titleIndex];
      if (!titleNode) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_INVALID_EDIT",
          `title index ${edit.titleIndex} on primary clip ${edit.parentOrdinal} does not exist`,
          { edit },
        );
      }
      const textNode = getElementChildren(titleNode, "title").find((child) => child.tag === "text")?.node;
      const textStyleNode = textNode ? getElementChildren(textNode, "text").find((child) => child.tag === "text-style")?.node : undefined;
      if (!textStyleNode) {
        throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_EDIT", "target title has no editable <text-style>");
      }
      textStyleNode["text-style"] = [{ "#text": edit.text }];
    } else if (edit.kind === "update-audio-gain") {
      const audioNode = parent.attachedAudioNodes[edit.audioIndex];
      if (!audioNode) {
        throw new FcpxmlSubsetError(
          "FCPXML_SUBSET_INVALID_EDIT",
          `attached audio index ${edit.audioIndex} on primary clip ${edit.parentOrdinal} does not exist`,
          { edit },
        );
      }
      if (!Number.isFinite(edit.gainDb)) {
        throw new FcpxmlSubsetError("FCPXML_SUBSET_INVALID_EDIT", `invalid gainDb "${edit.gainDb}"`);
      }
      const amount = `${edit.gainDb}dB`;
      const existingVolume = getElementChildren(audioNode, "asset-clip").find((child) => child.tag === "adjust-volume")?.node;
      if (existingVolume) {
        setAttr(existingVolume, "amount", amount);
      } else {
        const children = getChildren(audioNode, "asset-clip");
        children.push({ "adjust-volume": [], ":@": { "@_amount": amount } });
        audioNode["asset-clip"] = children;
      }
    }
  }

  // Strip any existing XML declaration node so we emit a clean DTD-valid header.
  const bodyNodes = inspected.tree.filter((node) => !("?xml" in node));
  const serializedBody = xmlBuilder.build(bodyNodes).trim();
  const emittedXml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n${serializedBody}\n`;

  // Independently re-validate emitted XML to fail closed on any invariant breach.
  const afterManifest = extractFcpxmlSubsetManifest(emittedXml);
  return {
    xml: emittedXml,
    digest: afterManifest.xmlDigest,
    beforeManifest,
    afterManifest,
  };
}

export function characterizeFcpxmlSubsetIrInteroperability(xml: string): FcpxmlSubsetIrInteroperabilityReport {
  const manifest = extractFcpxmlSubsetManifest(xml);
  const negativeLaneAudioClips = manifest.primaryClips.reduce((total, clip) => total + clip.attachedAudio.length, 0);
  const basicTitles = manifest.primaryClips.reduce((total, clip) => total + clip.attachedTitles.length, 0);

  return {
    subsetId: FCPXML_SUBSET_ID,
    canonicalAuthoredModel: "timeline-ir",
    claimsGeneralLosslessness: false,
    claimsNativeEditability: false,
    preservedInTimelineIr: [
      "primary-asset-clip-order-and-rational-ranges",
      "basic-title-text",
      "audio-gain-and-role-intent",
      "source-digest-and-local-file-bindings",
    ],
    requiresXmlPreservingBoundary: [
      "parent-relative-attachment-offsets",
      "negative-audio-lane-xml-structure",
      "declared-source-representation-elements",
      "fcpxml-format-and-effect-resource-ids",
    ],
    observedCounts: {
      primaryClips: manifest.primaryClips.length,
      negativeLaneAudioClips,
      basicTitles,
      declaredSources: manifest.sources.length,
    },
  };
}
