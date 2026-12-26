import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { TimelineIr } from "@framekit/runtime";
import type { TimelineIrToFcpxmlResult } from "./timeline-ir-fcpxml.js";

type Revision = Readonly<TimelineIrToFcpxmlResult["provenance"]["revision"]>;
type Media = Readonly<{ url: string; identity: string; sha256: string }>;
type NamedIdentity = Readonly<{ uid: string; name: string }>;

/** Supplied by the trusted observer, never by the XML or an untrusted request. */
export interface DestinationObservation {
  readonly destinationUrl: string;
  readonly parentIdentity: string;
  readonly destinationState: "absent" | "occupied" | "unknown";
  readonly canonicalAncestors: boolean;
  readonly media: readonly Media[];
}

export interface DestinationManifest {
  readonly schemaVersion: 1;
  readonly format: "fcpxml";
  readonly version: "1.11";
  readonly xmlSha256: string;
  readonly destinationUrl: string;
  readonly parentIdentity: string;
  readonly event: NamedIdentity;
  readonly project: NamedIdentity;
  readonly revision: Revision;
  readonly timelineDigest: string;
  readonly media: readonly Media[];
}

export interface DestinationValidationInput {
  bytes: Uint8Array;
  manifest: DestinationManifest;
  /** From the separate approval record, never recomputed from the candidate. */
  approvedManifestSha256: string;
  current: DestinationObservation & {
    revision: Revision;
    timelineDigest: string;
    controlThroughCreation: boolean;
  };
}

function requireMatch(value: unknown, field: string): asserts value {
  if (!value) throw new Error("FCPXML_DESTINATION_MISMATCH: " + field);
}

function sha256(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Stable across JSON persistence that reorders object keys. Arrays retain order.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

/** Same revision separation as the legacy digest, with locale-independent key ordering. */
export function destinationTimelineDigest({ revision: _revision, ...content }: TimelineIr) {
  return sha256(canonical(content));
}

export function canonicalFilePath(url: string, library = false) {
  const path = fileURLToPath(url);
  requireMatch(pathToFileURL(path).href === url && !/[\\:\x00-\x1f\x7f]|%[a-f\d]{2}/i.test(path)
    && path.split("/").slice(1).every(component => component.trim() === component && component.length > 0),
  "canonical local URL");
  if (library) {
    requireMatch(/\/[^/.][^/]*\.fcpbundle$/.test(path) && !/\.fcpbundle\//i.test(path), "library path");
  }
  return path;
}

function checkObservation(snapshot: DestinationObservation) {
  canonicalFilePath(snapshot.destinationUrl, true);
  requireMatch(snapshot.destinationState === "absent" && snapshot.canonicalAncestors === true
    && snapshot.parentIdentity.trim(), "parent or destination");
  const urls = new Set<string>();
  for (const item of snapshot.media) {
    canonicalFilePath(item.url);
    requireMatch(!urls.has(item.url) && item.identity.trim() && /^[a-f0-9]{64}$/.test(item.sha256), "media");
    urls.add(item.url);
  }
}

// Only accept the compiler's single library structure. Never follow XML URLs or load a DTD.
function checkDocument(bytes: Uint8Array, manifest: DestinationManifest) {
  requireMatch(sha256(bytes) === manifest.xmlSha256, "XML digest");
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  requireMatch(!xml.replace("<!DOCTYPE fcpxml>", "").includes("<!") && XMLValidator.validate(xml) === true, "XML");
  const counts = new Map<string, number>();
  const root = new XMLParser({ ignoreAttributes: false, trimValues: false, attributeNamePrefix: "@",
    parseAttributeValue: false,
    updateTag(name) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return name;
    },
  }).parse(xml).fcpxml;
  requireMatch(root?.["@version"] === "1.11" && manifest.version === "1.11"
    && manifest.format === "fcpxml" && manifest.schemaVersion === 1, "version");
  const options = root["import-options"];
  const option = options?.option;
  requireMatch(option?.["@key"] === "library location" && option["@value"] === manifest.destinationUrl
    && Object.keys(option).length === 2 && Object.keys(options).length === 1
    && Object.keys(root.library ?? {}).filter(key => key !== "#text").join() === "event"
    && ["fcpxml", "import-options", "option", "resources", "library", "event", "project", "sequence", "spine"]
      .every(name => counts.get(name) === 1), "library location");
  const event = root.library.event;
  const project = event?.project;
  requireMatch(event?.["@uid"] === manifest.event.uid && event["@name"] === manifest.event.name
    && project?.["@uid"] === manifest.project.uid && project["@name"] === manifest.project.name
    && project.sequence?.spine !== undefined, "event or project");
  const urls = new Set<string>();
  const assets = [root.resources?.asset ?? []].flat();
  requireMatch((counts.get("asset") ?? 0) === assets.length && (counts.get("media-rep") ?? 0) === assets.length, "media URLs");
  for (const asset of assets) {
    const rep = asset["media-rep"];
    requireMatch(rep?.["@kind"] === "original-media" && typeof rep["@src"] === "string", "media reference");
    urls.add(rep["@src"]);
  }
  requireMatch(urls.size === manifest.media.length && manifest.media.every(item => urls.has(item.url)), "media URLs");
}

export function bindDestination(document: TimelineIrToFcpxmlResult, snapshot: DestinationObservation) {
  checkObservation(snapshot);
  const { xml, provenance, destination, target } = document;
  const manifest: DestinationManifest = Object.freeze({
    schemaVersion: 1, format: document.format, version: document.version, xmlSha256: document.digest,
    destinationUrl: snapshot.destinationUrl, parentIdentity: snapshot.parentIdentity,
    event: Object.freeze({ uid: target.eventUid, name: target.eventName! }),
    project: Object.freeze({ uid: destination.projectUid, name: destination.projectName }),
    revision: Object.freeze({ ...provenance.revision }), timelineDigest: provenance.timelineDigest,
    media: Object.freeze(snapshot.media.map(({ url, identity, sha256 }) => Object.freeze({ url, identity, sha256 }))),
  });
  checkDocument(Buffer.from(xml), manifest);
  return Object.freeze({ xml, manifest, manifestSha256: sha256(canonical(manifest)) });
}

/** Pure last-sender check. Success alone never authorizes an open or protects a mutable staging path. */
export function validateDestinationFcpxml(input: DestinationValidationInput) {
  const { manifest, approvedManifestSha256, current } = input;
  requireMatch(sha256(canonical(manifest)) === approvedManifestSha256, "approval");
  checkObservation(current);
  requireMatch(current.destinationUrl === manifest.destinationUrl && current.parentIdentity === manifest.parentIdentity,
    "destination");
  requireMatch(current.timelineDigest === manifest.timelineDigest && canonical(current.revision) === canonical(manifest.revision),
    "revision");
  requireMatch(canonical(current.media) === canonical(manifest.media), "media identities or hashes");
  checkDocument(Uint8Array.from(input.bytes), manifest);
  return current.controlThroughCreation === true
    ? { status: "validated" } as const
    : { status: "blocked", reason: "destination-control-required" } as const;
}
