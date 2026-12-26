import { bindDestination, destinationTimelineDigest, type DestinationObservation } from "./destination-fcpxml.js";
import { planFcpxmlDissolve } from "./fcpxml-transition-plan.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  TimelineIr,
  TimelineIrOccurrence,
  TimelineIrTitle,
} from "@framekit/runtime";
import { isVisualOverlay, overlayRectangle, timelineIrDigest, validateTimelineIr } from "@framekit/runtime";

export const FRAMEKIT_FCPXML_VERSION = "1.11" as const;
const AUDIO_CROSSFADE_EFFECT_ID = "effect-audio-crossfade";
const CROSS_DISSOLVE_EFFECT_ID = "effect-cross-dissolve";
const CROSS_DISSOLVE_EFFECT_UID = "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265";
const BASIC_TITLE_EFFECT_ID = "effect-basic-title";
const AUDIO_FORMAT_ID = "format-audio";
const BASIC_TITLE_EFFECT_UID = ".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti";

/** Stable Final Cut identities required for target-bound publication. */
export interface FinalCutTargetIdentity {
  libraryUid: string;
  eventUid: string;
  projectUid: string;
  sequenceUid: string;
}

/** The provider identity that owns the destination project and sequence. */
export interface TimelineIrToFcpxmlTarget extends FinalCutTargetIdentity {
  provider: "final-cut";
  eventName?: string;
  /** Reusing an existing project is opt-in; versioned is the safe default. */
  materialization?: "versioned" | "reuse-existing";
}

export interface TimelineIrToFcpxmlOptions {
  target: TimelineIrToFcpxmlTarget;
  version?: typeof FRAMEKIT_FCPXML_VERSION;
  /** Match a companion movie while retaining each source's own format. */
  sequenceDimensions?: { width: number; height: number };
  /** Explicit requested font; installation on the Final Cut target is not implied. */
  basicTitleFont?: { family: string; style: string; postscriptName: string; digest: string };
}

export interface TimelineIrMaterializationCoverage {
  exact: string[];
  degraded: string[];
  unsupported: string[];
}

export interface TimelineIrMaterializationProvenance {
  source: "framekit-timeline-ir";
  schemaVersion: 1;
  projectId: string;
  sequenceId: string;
  revision: TimelineIr["revision"];
  timelineDigest: string;
  target: FinalCutTargetIdentity;
  destination: {
    projectUid: string;
    sequenceUid: string;
  };
}

export interface TimelineIrToFcpxmlResult {
  format: "fcpxml";
  version: typeof FRAMEKIT_FCPXML_VERSION;
  xml: string;
  digest: string;
  target: TimelineIrToFcpxmlTarget;
  destination: {
    mode: "versioned" | "reuse-existing";
    projectUid: string;
    sequenceUid: string;
    projectName: string;
    sequenceName: string;
  };
  resourceIds: Record<string, string>;
  coverage: TimelineIrMaterializationCoverage;
  provenance: TimelineIrMaterializationProvenance;
}

interface RenderableElement {
  id: string;
  kind: "asset-clip" | "gap" | "title" | "marker" | "caption" | "transition";
  startTime: { value: string; timescale: string };
  durationTime: { value: string; timescale: string };
  lane?: number;
  parentId?: string;
  name?: string;
  resourceId?: string;
  sourceStartTime?: { value: string; timescale: string };
  role?: "audio" | "music";
  nativeAudioRole?: string;
  gainDb?: number;
  enabled?: boolean;
  text?: string;
  position?: TimelineIrTitle["position"];
  overlay?: TimelineIrOccurrence["transform"];
  frameAlignmentAdjusted?: boolean;
  sourceRangeAdjusted?: boolean;
  beforeId?: string;
  afterId?: string;
}

/**
 * Compiles a complete provider-neutral Timeline IR into a new FCPXML
 * document. The target binding is mandatory because names are not stable
 * enough to identify a Final Cut destination.
 */
export function compileTimelineIrToFcpxml(
  timeline: TimelineIr,
  options: TimelineIrToFcpxmlOptions,
): TimelineIrToFcpxmlResult {
  return compileDocument(timeline, options);
}

/** Fresh export only. Callers allocate unused target identities before approval. */
export function compileDestinationFcpxml(
  timeline: TimelineIr,
  options: TimelineIrToFcpxmlOptions & { target: TimelineIrToFcpxmlTarget & { eventName: string } },
  observation: DestinationObservation,
) {
  if (options.target.materialization === "reuse-existing" || !observation.destinationUrl) {
    throw new Error("FCPXML_NEW_DESTINATION_REQUIRED");
  }
  const document = compileDocument(timeline, options, observation.destinationUrl);
  for (const resource of timeline.resources) {
    if (resource.sourceDigest === undefined) continue;
    const url = resource.source!.startsWith("file://") ? resource.source : pathToFileURL(resource.source!).href;
    const observed = observation.media.find(item => item.url === url);
    if (!observed || observed.sha256 !== resource.sourceDigest.replace(/^sha256:/, "")) {
      throw new Error("FCPXML_MEDIA_DIGEST_MISMATCH");
    }
  }
  return bindDestination(document, observation);
}

function compileDocument(
  timeline: TimelineIr,
  options: TimelineIrToFcpxmlOptions,
  destinationUrl?: string,
): TimelineIrToFcpxmlResult {
  validateTimelineIr(timeline);
  if (timeline.sequence.timecodeStart && parseExactRational(timeline.sequence.timecodeStart).value !== 0n) {
    throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: nonzero timecode origin requires verified frame-grid handling");
  }
  if (timeline.sequence.frameGridOrigin && parseExactRational(timeline.sequence.frameGridOrigin).value !== 0n) {
    throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: nonzero frame-grid origin requires verified handling");
  }
  const version = options.version ?? FRAMEKIT_FCPXML_VERSION;
  if (version !== FRAMEKIT_FCPXML_VERSION) {
    throw new Error(`FCPXML_VERSION_UNSUPPORTED: ${String(version)}`);
  }
  validateTarget(options.target);
  if (options.basicTitleFont !== undefined) {
    const font = options.basicTitleFont;
    if (!font || typeof font !== "object" || Array.isArray(font) || ![font.family, font.style, font.postscriptName].every((value) => typeof value === "string" && value.trim()) || typeof font.digest !== "string" || !/^[a-f0-9]{64}$/.test(font.digest)) {
      throw new Error("FCPXML_TITLE_FONT_INVALID: family, style, PostScript name and SHA-256 are required");
    }
    for (const value of [font.family, font.style, font.postscriptName]) xmlEscape(value);
  }
  const titles = timeline.sequence.titles ?? [];
  const boundFonts = titles.map(({ font }) => font).filter((font): font is NonNullable<typeof font> => font !== undefined);
  if (boundFonts.length && boundFonts.length !== titles.length) {
    throw new Error("FCPXML_TITLE_FONT_UNBOUND: every title must bind the selected font");
  }
  const sameFont = (left: NonNullable<typeof boundFonts[number]>, right: NonNullable<typeof boundFonts[number]>) =>
    left.family === right.family && left.style === right.style && left.postscriptName === right.postscriptName && left.digest === right.digest;
  const canonicalFont = boundFonts[0];
  if (canonicalFont && (boundFonts.some((font) => !sameFont(font, canonicalFont)) || options.basicTitleFont && !sameFont(canonicalFont, options.basicTitleFont))) {
    throw new Error("FCPXML_TITLE_FONT_MISMATCH: title fonts must match the selected asset");
  }
  const explicitTitleFont = canonicalFont ?? options.basicTitleFont;
  const unsupported = unsupportedFeatures(timeline);
  if (unsupported.length > 0) {
    throw new Error(`FCPXML_UNSUPPORTED_TIMELINE_FEATURE: ${unsupported.join(", ")}`);
  }
  const dimensions = options.sequenceDimensions;
  if (dimensions !== undefined && (!dimensions || !Number.isSafeInteger(dimensions.width) || dimensions.width <= 0
    || !Number.isSafeInteger(dimensions.height) || dimensions.height <= 0)) {
    throw new Error("FCPXML_INVALID_SEQUENCE_DIMENSIONS: expected positive integer width and height");
  }
  const timelineDigest = destinationUrl ? destinationTimelineDigest(timeline) : timelineIrDigest(timeline);
  const destination = resolveDestination(timeline, options.target, timelineDigest, explicitTitleFont, dimensions);
  const dissolve = timeline.sequence.transitions?.length ? planFcpxmlDissolve(timeline) : undefined;

  // Preserve legacy collation, but approved bytes must be portable across hosts.
  const compareIds = destinationUrl
    ? (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
    : (a: string, b: string) => a.localeCompare(b);
  const resources = [...timeline.resources].sort((left, right) => compareIds(left.id, right.id));
  const resourceIds = createResourceIds(resources);
  const resourceNames = uniqueResourceNames(resources);
  const elements = alignRenderableElements(
    renderableElements(timeline, resourceIds),
    timeline.sequence.frameDuration,
    new Set(resources.filter(({ mediaKind }) => mediaKind === "audio").map(({ id }) => resourceIds.get(id)!)),
  );
  if (dissolve) {
    const before = elements.find((element) => element.id === dissolve.beforeId);
    const after = elements.find((element) => element.id === dissolve.afterId);
    if (!before || before.kind !== "asset-clip" || before.parentId !== undefined) throw new Error("FCPXML_DISSOLVE_ADJACENCY: outgoing clip is not a primary asset");
    before.durationTime = dissolve.beforeDurationTime;
    if (!after || after.kind !== "asset-clip" || after.parentId !== undefined) throw new Error("FCPXML_DISSOLVE_ADJACENCY: incoming clip is not a primary asset");
    after.startTime = dissolve.afterStartTime;
    after.sourceStartTime = dissolve.afterSourceStartTime;
    after.durationTime = dissolve.afterDurationTime;
    const afterEnd = addExactTimes(after.startTime, after.durationTime);
    for (const element of elements) {
      if (element.kind !== "title" || element.parentId !== dissolve.beforeId) continue;
      const end = addExactTimes(element.startTime, element.durationTime);
      if (compareExactTimes(element.startTime, dissolve.startTime) >= 0 && compareExactTimes(end, afterEnd) <= 0) {
        element.parentId = after.id;
      }
    }
    elements.push({ id: dissolve.id, kind: "transition", startTime: dissolve.startTime, durationTime: dissolve.durationTime, name: "Cross Dissolve", resourceId: CROSS_DISSOLVE_EFFECT_ID, beforeId: dissolve.beforeId, afterId: dissolve.afterId });
  }
  const sourceBounds = new Map(resources.filter((resource) => resource.sourceRange).map((resource) => [resourceIds.get(resource.id)!, resource.sourceRange!]));
  for (const element of elements) {
    if (element.kind !== "asset-clip" || !element.resourceId) continue;
    const range = sourceBounds.get(element.resourceId);
    if (!range) continue;
    const start = element.sourceStartTime ?? { value: "0", timescale: "1" };
    const end = addExactTimes(start, element.durationTime);
    if (compareExactTimes(start, range.start) < 0 || compareExactTimes(end, addExactTimes(range.start, range.duration)) > 0) {
      throw new Error(`FCPXML_SOURCE_RANGE_OUT_OF_BOUNDS: frame rounding moved ${element.id} outside its source range`);
    }
  }
  const elementIds = new Set<string>();
  for (const element of elements) {
    if (elementIds.has(element.id)) throw new Error(`FCPXML_DUPLICATE_ELEMENT_ID: ${element.id}`);
    elementIds.add(element.id);
  }
  const formatId = "r1";
  const positionedTitles = titles.some((title) => title.position !== undefined);
  const hasOverlays = elements.some(element => element.overlay);
  if (hasOverlays && (dissolve || titles.length)) {
    throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: overlay ordering with transitions or titles");
  }
  const primaryMediaIds = new Set(timeline.sequence.occurrences.filter((occurrence) => occurrence.track === 0
    && (occurrence.role === undefined || occurrence.role === "video")).map((occurrence) => occurrence.mediaId));
  const formatResources = positionedTitles || hasOverlays ? resources.filter((resource) => primaryMediaIds.has(resource.id))
    : resources.filter(resource => resource.mediaKind !== "image");
  const projectVideo = dimensions ?? formatResources.flatMap((resource) => resource.metadata?.streams.filter((stream) =>
    stream.kind === "video" && stream.width !== undefined && stream.height !== undefined) ?? [])[0];
  if ((positionedTitles || hasOverlays) && (!projectVideo?.width || !projectVideo.height)) {
    throw new Error("FCPXML_TITLE_POSITION_DIMENSIONS_UNAVAILABLE: positioned titles require an explicit project video format");
  }
  if (positionedTitles || hasOverlays) {
    for (const mediaId of primaryMediaIds) {
      const video = resources.find((resource) => resource.id === mediaId)?.metadata?.streams.find((stream) => stream.kind === "video");
      if (!video?.width || !video.height) {
        throw new Error("FCPXML_TITLE_POSITION_DIMENSIONS_UNAVAILABLE: positioned titles require dimensions for all primary video sources");
      }
      if (video.width !== projectVideo!.width || video.height !== projectVideo!.height) {
        throw new Error("FCPXML_TITLE_POSITION_FORMAT_AMBIGUOUS: positioned titles require matching dimensions for all primary video sources");
      }
    }
  }
  if (hasOverlays) {
    for (const item of timeline.sequence.occurrences.filter(isVisualOverlay)) {
      const resource = resources.find(resource => resource.id === item.mediaId);
      if (!resource) throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: missing overlay resource");
      try {
        overlayRectangle(item, resource, { width: projectVideo!.width!, height: projectVideo!.height! });
      } catch (error) {
        throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: invalid overlay rectangle", { cause: error });
      }
    }
  }
  const projectDimensions = projectVideo?.width && projectVideo.height
    ? ` width="${projectVideo.width}" height="${projectVideo.height}"`
    : "";
  const projectFormatName = projectVideo?.width && projectVideo.height
    ? predefinedVideoFormatName(projectVideo.width, projectVideo.height, timeline.sequence.frameDuration)
    : undefined;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    `<fcpxml version="${FRAMEKIT_FCPXML_VERSION}">`,
    ...(destinationUrl ? [
      `  <import-options><option key="library location" value="${xmlEscape(destinationUrl)}"/></import-options>`,
    ] : []),
    "  <resources>",
    `    <format id="${formatId}"${projectFormatName ? ` name="${projectFormatName}"` : ""} frameDuration="${formatRational(timeline.sequence.frameDuration, "sequence.frameDuration")}"${projectDimensions} />`,
    ...(resources.some((resource) => resource.mediaKind === "audio")
      ? [`    <format id="${AUDIO_FORMAT_ID}" name="FFFrameRateUndefined" />`]
      : []),
    ...resources.flatMap((resource) => renderResourceFormat(resource, resourceIds.get(resource.id)!)),
    ...(timeline.sequence.titles?.length
      ? [`    <effect id="${BASIC_TITLE_EFFECT_ID}" name="Basic Title" uid="${BASIC_TITLE_EFFECT_UID}" />`]
      : []),
    ...(dissolve ? [
      `    <effect id="${CROSS_DISSOLVE_EFFECT_ID}" name="Cross Dissolve" uid="${CROSS_DISSOLVE_EFFECT_UID}" />`,
      `    <effect id="${AUDIO_CROSSFADE_EFFECT_ID}" name="Audio Crossfade" uid="FFAudioTransition" />`,
    ] : []),
    ...resources.map((resource) => renderResource(resource, resourceIds.get(resource.id)!, resourceNames.get(resource.id)!)),
    "  </resources>",
    "  <library>",
    `    <event uid="${xmlEscape(options.target.eventUid)}" name="${xmlEscape(options.target.eventName ?? "Framekit Event")}">`,
    `      <project uid="${xmlEscape(destination.projectUid)}" name="${xmlEscape(destination.projectName)}">`,
    `        <sequence format="${formatId}" duration="${formatRational(timeline.sequence.durationTime, "sequence.durationTime")}"${timeline.sequence.timecodeStart ? ` tcStart="${formatRational(timeline.sequence.timecodeStart, "sequence.timecodeStart")}"` : ""}>`,
    "          <spine>",
    ...renderElements(elements, compareIds, explicitTitleFont, projectVideo?.width && projectVideo.height ? { width: projectVideo.width, height: projectVideo.height } : undefined),
    "          </spine>",
    "        </sequence>",
    "      </project>",
    "    </event>",
    "  </library>",
    "</fcpxml>",
    "",
  ];
  const xml = lines.join("\n");
  return {
    format: "fcpxml",
    version: FRAMEKIT_FCPXML_VERSION,
    xml,
    digest: createHash("sha256").update(xml).digest("hex"),
    target: structuredClone(options.target),
    destination,
    resourceIds: Object.fromEntries([...resourceIds.entries()].sort(([left], [right]) => compareIds(left, right))),
    coverage: materializationCoverage(timeline, destination.mode, elements, explicitTitleFont !== undefined),
    provenance: {
      source: "framekit-timeline-ir",
      schemaVersion: 1,
      projectId: timeline.project.id,
      sequenceId: timeline.sequence.id,
      revision: structuredClone(timeline.revision),
      timelineDigest,
      target: {
        libraryUid: options.target.libraryUid,
        eventUid: options.target.eventUid,
        projectUid: options.target.projectUid,
        sequenceUid: options.target.sequenceUid,
      },
      destination: {
        projectUid: destination.projectUid,
        sequenceUid: destination.sequenceUid,
      },
    },
  };
}

function unsupportedFeatures(timeline: TimelineIr): string[] {
  const unsupported = new Set<string>();
  if (timeline.sequence.titles?.some(({ style }) => style !== undefined)) {
    unsupported.add("styled-titles");
  }
  for (const occurrence of timeline.sequence.occurrences) {
    if (occurrence.transform !== undefined && !(isVisualOverlay(occurrence) && timeline.resources.some(r => r.id === occurrence.mediaId && r.sourceKind === "local-file"))) unsupported.add("transforms");
    if (occurrence.fadeIn !== undefined || occurrence.fadeOut !== undefined) unsupported.add("audio-fades");
    if (occurrence.role === "title") unsupported.add("title-occurrences");
  }
  for (const element of timeline.sequence.storyElements) {
    if (element.kind !== "gap") unsupported.add(`story-element:${element.kind}`);
  }
  return [...unsupported].sort((left, right) => left.localeCompare(right));
}

function materializationCoverage(
  timeline: TimelineIr,
  destinationMode: TimelineIrToFcpxmlResult["destination"]["mode"],
  elements: readonly RenderableElement[],
  hasExplicitTitleFont: boolean,
): TimelineIrMaterializationCoverage {
  const exact = new Set([
    "artifact",
    "project",
    "sequence",
    "resources",
    "source-ranges",
    "primary-storyline-order",
    "provenance",
  ]);
  const degraded = new Set<string>();
  if (elements.some(({ frameAlignmentAdjusted }) => frameAlignmentAdjusted)) {
    degraded.add("video-edit-frame-rounding");
  }
  if (elements.some(({ sourceRangeAdjusted }) => sourceRangeAdjusted)) exact.delete("source-ranges");
  if (timeline.sequence.transitions?.length) {
    exact.delete("source-ranges");
    degraded.add("transition-audio-and-roundtrip-unverified");
  }
  const images = new Set(timeline.resources.filter(resource => resource.mediaKind === "image").map(resource => resource.id));
  if (timeline.sequence.occurrences.some(item => item.mediaId && images.has(item.mediaId))) exact.add("image-overlays");
  if (elements.some(({ parentId }) => parentId !== undefined)) exact.add("connected-elements");
  if (timeline.sequence.occurrences.some(({ role }) => role !== undefined)) exact.add("roles");
  if (timeline.sequence.occurrences.some(({ gainDb }) => gainDb !== undefined)) exact.add("gain");
  if (timeline.sequence.occurrences.some(({ enabled }) => enabled !== undefined)) exact.add("enabled");
  if (timeline.sequence.titles?.length) {
    exact.add("editable-titles");
    if (hasExplicitTitleFont) degraded.add("native-title-font-availability-unverified");
    if (timeline.sequence.titles.some((title) => title.position !== undefined)) {
      degraded.add("native-title-position-unverified");
      degraded.add("title-position-roundtrip-unverified");
    }
  }
  if (destinationMode === "versioned") exact.add("versioned-destination");
  if (timeline.sequence.markers.length > 0) exact.add("markers");
  if (timeline.sequence.captions.length > 0) exact.add("captions");
  return { exact: [...exact].sort(), degraded: [...degraded].sort(), unsupported: [] };
}

function alignRenderableElements(
  elements: RenderableElement[],
  frameDuration: { value: string; timescale: string },
  audioResourceIds: ReadonlySet<string>,
): RenderableElement[] {
  return elements.map((element) => {
    if (element.kind === "asset-clip" && element.resourceId !== undefined && audioResourceIds.has(element.resourceId)) {
      return element;
    }
    const endTime = addExactTimes(element.startTime, element.durationTime);
    const startTime = snapTimeToFrame(element.startTime, frameDuration);
    const alignedEndTime = snapTimeToFrame(endTime, frameDuration);
    const durationTime = subtractRational(alignedEndTime, startTime, `${element.id}.durationTime`);
    const zero = { value: "0", timescale: "1" };
    if (compareExactTimes(element.durationTime, zero) > 0 && compareExactTimes(durationTime, zero) === 0) {
      throw new Error(`FCPXML_EDIT_BELOW_FRAME_RESOLUTION: ${element.id}`);
    }
    const sourceStartTime = element.sourceStartTime
      ? snapTimeToFrame(element.sourceStartTime, frameDuration)
      : undefined;
    const adjusted = compareExactTimes(startTime, element.startTime) !== 0
      || compareExactTimes(durationTime, element.durationTime) !== 0
      || sourceStartTime !== undefined && compareExactTimes(sourceStartTime, element.sourceStartTime!) !== 0;
    const sourceRangeAdjusted = element.kind === "asset-clip"
      && (compareExactTimes(durationTime, element.durationTime) !== 0
        || sourceStartTime !== undefined && compareExactTimes(sourceStartTime, element.sourceStartTime!) !== 0);
    return {
      ...element,
      startTime,
      durationTime,
      ...(sourceStartTime ? { sourceStartTime } : {}),
      ...(adjusted ? { frameAlignmentAdjusted: true } : {}),
      ...(sourceRangeAdjusted ? { sourceRangeAdjusted: true } : {}),
    };
  });
}

function snapTimeToFrame(
  value: { value: string; timescale: string },
  frameDuration: { value: string; timescale: string },
): { value: string; timescale: string } {
  const time = parseExactRational(value);
  const frame = parseExactRational(frameDuration);
  if (time.value < 0n || frame.value <= 0n) throw new Error("FCPXML_INVALID_TIME: frame alignment requires non-negative time and positive frame duration");
  const frameNumerator = time.value * frame.timescale;
  const frameDenominator = time.timescale * frame.value;
  let frames = frameNumerator / frameDenominator;
  if ((frameNumerator % frameDenominator) * 2n >= frameDenominator) frames += 1n;
  const numerator = frames * frame.value;
  const denominator = frame.timescale;
  const divisor = greatestCommonDivisor(numerator, denominator);
  return { value: String(numerator / divisor), timescale: String(denominator / divisor) };
}

function predefinedVideoFormatName(
  width: number,
  height: number,
  frameDuration: { value: string; timescale: string },
): string | undefined {
  const raster = width === 1280 && height === 720
    ? "720p"
    : width === 1920 && height === 1080
      ? "1080p"
      : width === 3840 && height === 2160 || width === 4096 && height === 2160
        ? `${width}x${height}p`
        : undefined;
  if (!raster) return undefined;
  const parts = parseExactRational(frameDuration);
  const divisor = greatestCommonDivisor(parts.value, parts.timescale);
  const rate = `${parts.value / divisor}/${parts.timescale / divisor}`;
  const suffix: Record<string, string> = {
    "1001/24000": "2398",
    "1/24": "24",
    "1/25": "25",
    "1001/30000": "2997",
    "1/30": "30",
    "1/50": "50",
    "1001/60000": "5994",
    "1/60": "60",
  };
  const frameRate = suffix[rate];
  return frameRate ? `FFVideoFormat${raster}${frameRate}` : undefined;
}

function validateTarget(target: TimelineIrToFcpxmlTarget): void {
  if (!target || target.provider !== "final-cut") throw new Error("FCPXML_TARGET_BINDING_INVALID: provider must be final-cut");
  requireText(target.libraryUid, "libraryUid");
  requireText(target.eventUid, "eventUid");
  requireText(target.projectUid, "projectUid");
  requireText(target.sequenceUid, "sequenceUid");
  if (target.eventName !== undefined) requireText(target.eventName, "eventName");
  if (target.materialization !== undefined && !["versioned", "reuse-existing"].includes(target.materialization)) {
    throw new Error(`FCPXML_TARGET_BINDING_INVALID: unsupported materialization ${target.materialization}`);
  }
}

function resolveDestination(
  timeline: TimelineIr,
  target: TimelineIrToFcpxmlTarget,
  timelineDigest: string,
  titleFont?: TimelineIrToFcpxmlOptions["basicTitleFont"],
  dimensions?: TimelineIrToFcpxmlOptions["sequenceDimensions"],
): TimelineIrToFcpxmlResult["destination"] {
  if (target.materialization === "reuse-existing") {
    return {
      mode: "reuse-existing",
      projectUid: target.projectUid,
      sequenceUid: target.sequenceUid,
      projectName: timeline.project.name,
      sequenceName: timeline.project.name,
    };
  }

  const fontBinding = timeline.sequence.titles?.length && titleFont
    ? `:title-font:${JSON.stringify([titleFont.family, titleFont.style, titleFont.postscriptName, titleFont.digest])}:basic-title-defaults:63:center`
    : "";
  const formatBinding = dimensions ? `:raster:${dimensions.width}x${dimensions.height}` : "";
  const revisionKey = shortHash(`${timeline.project.id}:${timeline.sequence.id}:${timeline.revision.id}:${timeline.revision.sequence}:${timeline.revision.timestamp}:${timelineDigest}${fontBinding}${formatBinding}`);
  const projectName = timeline.project.name;
  return {
    mode: "versioned",
    projectUid: `${safeId(target.projectUid)}-framekit-${revisionKey}`,
    sequenceUid: `${safeId(target.sequenceUid)}-framekit-${revisionKey}`,
    projectName,
    sequenceName: projectName,
  };
}

function createResourceIds(resources: TimelineIr["resources"]): Map<string, string> {
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const resource of resources) {
    if (resource.mediaKind !== "video" && resource.mediaKind !== "image" && resource.mediaKind !== "audio") {
      throw new Error(`FCPXML_UNSUPPORTED_RESOURCE_KIND: ${resource.mediaKind}`);
    }
    requireText(resource.source, `resource ${resource.id}.source`);
    const source = resource.source!;
    if (!source.startsWith("file://") && !isAbsolute(source)) {
      throw new Error(`FCPXML_RESOURCE_SOURCE_UNSUPPORTED: resource ${resource.id} requires an absolute path or file URL`);
    }
    const base = `resource-${safeId(resource.id)}`;
    let candidate = base;
    if (used.has(candidate)) candidate = `${base}-${shortHash(resource.id)}`;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${base}-${shortHash(resource.id)}-${suffix++}`;
    ids.set(resource.id, candidate);
    used.add(candidate);
  }
  return ids;
}

function uniqueResourceNames(resources: TimelineIr["resources"]): Map<string, string> {
  const counts = new Map<string, number>();
  const names = new Map<string, string>();
  for (const resource of resources) {
    const count = (counts.get(resource.name) ?? 0) + 1;
    counts.set(resource.name, count);
    names.set(resource.id, count === 1 ? resource.name : `${resource.name} (${count})`);
  }
  return names;
}

function renderResource(
  resource: TimelineIr["resources"][number],
  id: string,
  name: string,
): string {
  const source = resource.source!;
  let src: string;
  try {
    src = source.startsWith("file://") ? new URL(source).toString() : pathToFileURL(source).toString();
  } catch (error) {
    throw new Error(`FCPXML_RESOURCE_SOURCE_UNSUPPORTED: resource ${resource.id} has an invalid file URL: ${error instanceof Error ? error.message : String(error)}`);
  }
  const videoAttribute = resource.mediaKind !== "audio" ? ' hasVideo="1"' : ' hasVideo="0"';
  const metadata = resource.metadata;
  const video = metadata?.streams.find((stream) => stream.kind === "video");
  const audio = metadata?.streams.find((stream) => stream.kind === "audio");
  const timingAttributes = resource.mediaKind === "image" ? ' start="0s"' : resource.sourceRange
    ? ` start="${formatRational(resource.sourceRange.start, `resource ${resource.id}.sourceRange.start`)}" duration="${formatRational(resource.sourceRange.duration, `resource ${resource.id}.sourceRange.duration`)}"`
    : metadata
      ? ` start="0s" duration="${formatRational(metadata.durationTime, `resource ${resource.id}.durationTime`)}"`
      : "";
  const formatAttribute = video?.width && video.height && (video.frameRate || resource.mediaKind === "image")
    ? ` format="format-${id}"`
    : resource.mediaKind === "audio"
      ? ` format="${AUDIO_FORMAT_ID}"`
      : "";
  const audioAttribute = resource.mediaKind === "audio"
    ? ' hasAudio="1"'
    : metadata?.streams
      ? ` hasAudio="${audio ? "1" : "0"}"`
      : "";
  const sourceAttributes = `${video ? ' videoSources="1"' : ""}${audio ? ' audioSources="1"' : ""}`;
  const audioDetails = audio?.channels && audio.sampleRate
    ? ` audioChannels="${audio.channels}" audioRate="${audio.sampleRate}"`
    : "";
  return `    <asset id="${xmlEscape(id)}" name="${xmlEscape(name)}"${timingAttributes}${videoAttribute}${formatAttribute}${audioAttribute}${sourceAttributes}${audioDetails}><media-rep kind="original-media" src="${xmlEscape(src)}" /></asset>`;
}

function renderResourceFormat(resource: TimelineIr["resources"][number], id: string): string[] {
  const video = resource.metadata?.streams.find((stream) => stream.kind === "video");
  if (resource.mediaKind === "image" && video?.width && video.height) {
    return [`    <format id="format-${id}" name="FFFrameRateUndefined" width="${video.width}" height="${video.height}" />`];
  }
  if (!video?.width || !video.height || !video.frameRate) return [];
  const frameDuration = { value: video.frameRate.timescale, timescale: video.frameRate.value };
  const formatName = predefinedVideoFormatName(video.width, video.height, frameDuration);
  return [`    <format id="format-${id}"${formatName ? ` name="${formatName}"` : ""} frameDuration="${formatRational(frameDuration, `resource ${resource.id}.frameRate`)}" width="${video.width}" height="${video.height}" />`];
}

function renderableElements(timeline: TimelineIr, resourceIds: Map<string, string>): RenderableElement[] {
  const occurrenceIds = new Set(timeline.sequence.occurrences.map(({ id }) => id));
  const elements: RenderableElement[] = timeline.sequence.occurrences.map((occurrence) => renderOccurrence(occurrence, timeline, resourceIds, occurrenceIds));
  for (const element of timeline.sequence.storyElements) {
    if (occurrenceIds.has(element.id) || element.occurrenceId !== undefined && occurrenceIds.has(element.occurrenceId)) continue;
    if (element.kind !== "gap") throw new Error(`FCPXML_UNSUPPORTED_STORY_ELEMENT: ${element.kind}`);
    if (element.attachedTo !== undefined && !occurrenceIds.has(element.attachedTo)) {
      throw new Error(`FCPXML_ATTACHMENT_TARGET_NOT_FOUND: ${element.id} -> ${element.attachedTo}`);
    }
    elements.push({
      id: element.id,
      kind: "gap",
      startTime: element.startTime,
      durationTime: element.durationTime,
      ...(element.lane !== undefined ? { lane: element.lane } : {}),
      ...(element.attachedTo !== undefined ? { parentId: element.attachedTo } : {}),
    });
  }
  for (const title of timeline.sequence.titles ?? []) {
    elements.push(renderableTitle(title, timeline));
  }
  for (const marker of timeline.sequence.markers) {
    elements.push({
      id: marker.id,
      kind: "marker",
      startTime: marker.startTime,
      durationTime: marker.durationTime,
      parentId: primaryAnchorForTime("marker", marker.id, marker.startTime, marker.durationTime, elements),
      name: marker.name,
    });
  }
  for (const caption of timeline.sequence.captions) {
    elements.push({
      id: caption.id,
      kind: "caption",
      startTime: caption.startTime,
      durationTime: caption.durationTime,
      parentId: primaryAnchorForTime("caption", caption.id, caption.startTime, caption.durationTime, elements),
      text: caption.text,
    });
  }
  return elements;
}

function primaryAnchorForTime(
  kind: "marker" | "caption",
  id: string,
  startTime: RenderableElement["startTime"],
  durationTime: RenderableElement["durationTime"],
  elements: readonly RenderableElement[],
): string {
  const endTime = addExactTimes(startTime, durationTime);
  const anchor = elements
    .filter((element) => element.parentId === undefined
      && (element.kind === "gap" || (element.kind === "asset-clip" && element.role === undefined)))
    .filter((element) => compareExactTimes(startTime, element.startTime) >= 0
      && compareExactTimes(endTime, addExactTimes(element.startTime, element.durationTime)) <= 0)
    .sort((left, right) => compareExactTimes(right.startTime, left.startTime))[0];
  if (!anchor) throw new Error(`FCPXML_${kind.toUpperCase()}_ANCHOR_NOT_FOUND: ${id}`);
  return anchor.id;
}

function renderableTitle(title: TimelineIrTitle, timeline: TimelineIr): RenderableElement {
  const titleEnd = addExactTimes(title.startTime, title.durationTime);
  const parent = timeline.sequence.occurrences.find((occurrence) => {
    if (occurrence.track !== 0 || occurrence.role !== undefined && occurrence.role !== "video") return false;
    const occurrenceEnd = addExactTimes(occurrence.startTime, occurrence.durationTime);
    return compareExactTimes(title.startTime, occurrence.startTime) >= 0
      && compareExactTimes(titleEnd, occurrenceEnd) <= 0;
  });
  if (!parent) {
    throw new Error(`FCPXML_TITLE_ANCHOR_NOT_FOUND: title ${title.id} must fit within one primary video occurrence`);
  }
  return {
    id: title.id,
    kind: "title",
    startTime: title.startTime,
    durationTime: title.durationTime,
    lane: title.lane,
    parentId: parent.id,
    name: title.id,
    resourceId: BASIC_TITLE_EFFECT_ID,
    text: title.text,
    ...(title.position ? { position: structuredClone(title.position) } : {}),
  };
}

function renderOccurrence(
  occurrence: TimelineIrOccurrence,
  timeline: TimelineIr,
  resourceIds: Map<string, string>,
  occurrenceIds: Set<string>,
): RenderableElement {
  if (occurrence.role === "title") throw new Error("FCPXML_UNSUPPORTED_OCCURRENCE_ROLE: title");
  if (occurrence.fadeIn !== undefined || occurrence.fadeOut !== undefined) {
    throw new Error(`FCPXML_UNSUPPORTED_OCCURRENCE_FIELD: ${occurrence.id} fades require an FCPXML audio-fade contract`);
  }
  const resource = occurrence.mediaId === undefined ? undefined : resourceIds.get(occurrence.mediaId);
  if (!resource) throw new Error(`FCPXML_MEDIA_BINDING_NOT_FOUND: occurrence ${occurrence.id} has no compiled resource`);
  const resourceDefinition = occurrence.mediaId === undefined
    ? undefined
    : timeline.resources.find(({ id }) => id === occurrence.mediaId);
  if (resourceDefinition && (occurrence.role === "video" && resourceDefinition.mediaKind !== "video" && resourceDefinition.mediaKind !== "image"
    || (occurrence.role === "audio" || occurrence.role === "music") && resourceDefinition.mediaKind !== "audio")) {
    throw new Error(`FCPXML_MEDIA_ROLE_MISMATCH: occurrence ${occurrence.id} cannot use ${resourceDefinition.mediaKind} resource as ${occurrence.role}`);
  }
  if (occurrence.attachedTo !== undefined && !occurrenceIds.has(occurrence.attachedTo)) {
    throw new Error(`FCPXML_ATTACHMENT_TARGET_NOT_FOUND: ${occurrence.id} -> ${occurrence.attachedTo}`);
  }
  const parentId = occurrence.attachedTo ?? musicAttachmentTarget(occurrence, timeline);
  const visualOverlay = isVisualOverlay(occurrence) && resourceDefinition?.sourceKind === "local-file";
  if (visualOverlay && resourceDefinition?.metadata?.streams.some(stream => stream.kind === "audio")) {
    throw new Error("FCPXML_UNSUPPORTED_TIMELINE_FEATURE: picture-in-picture requires silent video");
  }
  return {
    id: occurrence.id,
    kind: "asset-clip",
    startTime: occurrence.startTime,
    durationTime: occurrence.durationTime,
    ...(visualOverlay ? { overlay: occurrence.transform ?? { scaleX: 1, scaleY: 1 } } : {}),
    ...(occurrence.track > 0 ? { lane: occurrence.track } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    name: occurrence.name,
    resourceId: resource,
    ...(occurrence.sourceStartTime ? { sourceStartTime: occurrence.sourceStartTime } : {}),
    ...(occurrence.role === "audio" || occurrence.role === "music" ? { role: occurrence.role } : {}),
    ...(occurrence.nativeAudioRole ? { nativeAudioRole: occurrence.nativeAudioRole } : {}),
    ...(occurrence.gainDb !== undefined ? { gainDb: occurrence.gainDb } : {}),
    ...(occurrence.enabled !== undefined ? { enabled: occurrence.enabled } : {}),
  };
}

function musicAttachmentTarget(occurrence: TimelineIrOccurrence, timeline: TimelineIr): string | undefined {
  if (occurrence.role !== "music" || occurrence.track <= 0) return undefined;
  const parent = timeline.sequence.occurrences
    .filter((candidate) => candidate.track === 0
      && candidate.role === "video"
      && compareExactTimes(candidate.startTime, occurrence.startTime) <= 0)
    .sort((left, right) => compareExactTimes(right.startTime, left.startTime))[0];
  if (!parent) {
    throw new Error(`FCPXML_MUSIC_ANCHOR_NOT_FOUND: ${occurrence.id} must start at or after a primary video occurrence`);
  }
  return parent.id;
}

function renderElements(elements: RenderableElement[], compareIds: (a: string, b: string) => number, titleFont?: TimelineIrToFcpxmlOptions["basicTitleFont"], dimensions?: { width: number; height: number }): string[] {
  const byParent = new Map<string | undefined, RenderableElement[]>();
  const byId = new Map<string, RenderableElement>();
  for (const element of elements) {
    byId.set(element.id, element);
    const siblings = byParent.get(element.parentId) ?? [];
    siblings.push(element);
    byParent.set(element.parentId, siblings);
  }
  for (const siblings of byParent.values()) {
    siblings.sort((left, right) => {
      if (compareExactTimes(left.startTime, right.startTime) === 0 && left.kind !== right.kind) {
        if (left.kind === "transition") return -1;
        if (right.kind === "transition") return 1;
      }
      if (left.kind === "marker" && right.kind !== "marker") return 1;
      if (right.kind === "marker" && left.kind !== "marker") return -1;
      return compareTimedItems(left, right) || compareIds(left.id, right.id);
    });
  }
  const rendered = new Set<string>();
  const lines: string[] = [];
  let titleStyleNumber = 0;
  const render = (parentId: string | undefined, indent: string): void => {
    for (const element of byParent.get(parentId) ?? []) {
      if (rendered.has(element.id)) throw new Error(`FCPXML_CYCLIC_ATTACHMENT: ${element.id}`);
      rendered.add(element.id);
      const parentElement = element.parentId === undefined ? undefined : byId.get(element.parentId);
      const parentStartTime = element.parentId === undefined
        ? { value: "0", timescale: "1" }
        : parentElement?.startTime;
      if (!parentStartTime) throw new Error(`FCPXML_ATTACHMENT_TARGET_NOT_FOUND: ${element.id} -> ${element.parentId}`);
      const sourceRelative = parentElement?.kind === "asset-clip"
        && (element.kind === "title" || element.kind === "caption" || element.kind === "marker" || element.role === "music" || element.overlay !== undefined)
        && parentElement.sourceStartTime !== undefined;
      const offsetTime = subtractRational(
        sourceRelative ? addExactTimes(element.startTime, parentElement.sourceStartTime!) : element.startTime,
        parentStartTime,
        `${element.id}.startTime`,
      );
      const attributes = element.kind === "asset-clip"
        ? [
            `ref="${xmlEscape(element.resourceId!)}"`,
            `name="${xmlEscape(element.name!)}"`,
            `offset="${formatRational(offsetTime, `${element.id}.startTime`)}"`,
            ...(element.sourceStartTime ? [`start="${formatRational(element.sourceStartTime, `${element.id}.sourceStartTime`)}"`] : []),
            `duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}"`,
            ...(element.lane !== undefined ? [`lane="${String(element.lane)}"`] : []),
            ...(element.nativeAudioRole || element.role ? [`audioRole="${xmlEscape(element.nativeAudioRole ?? element.role!)}"`] : []),
            ...(element.enabled !== undefined ? [`enabled="${element.enabled ? "1" : "0"}"`] : []),
          ]
        : element.kind === "title"
          ? [
            `ref="${xmlEscape(element.resourceId!)}"`,
            `name="${xmlEscape(element.name!)}"`,
            `offset="${formatRational(offsetTime, `${element.id}.startTime`)}"`,
            `duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}"`,
            ...(element.lane !== undefined ? [`lane="${String(element.lane)}"`] : []),
          ]
          : element.kind === "gap"
          ? [
            `offset="${formatRational(offsetTime, `${element.id}.startTime`)}"`,
            `duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}"`,
            ...(element.lane !== undefined ? [`lane="${String(element.lane)}"`] : []),
          ]
          : element.kind === "marker"
            ? [
              `start="${formatRational(offsetTime, `${element.id}.startTime`)}"`,
              `duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}"`,
              `value="${xmlEscape(element.name!)}"`,
              `note="com.framekit.id:${xmlEscape(element.id)}"`,
            ]
            : [
              `offset="${formatRational(offsetTime, `${element.id}.startTime`)}"`,
              `duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}"`,
            ];
      if (element.kind === "transition") {
        lines.push(`${indent}<transition name="Cross Dissolve" offset="${formatRational(offsetTime, `${element.id}.startTime`)}" duration="${formatRational(element.durationTime, `${element.id}.durationTime`)}">`);
        lines.push(`${indent}  <filter-video ref="${CROSS_DISSOLVE_EFFECT_ID}" name="Cross Dissolve">`);
        lines.push(`${indent}    <param name="Look" key="1" value="11 (Video)" />`);
        lines.push(`${indent}    <param name="Amount" key="2" value="50" />`);
        lines.push(`${indent}    <param name="Ease" key="50" value="2 (In &amp; Out)" />`);
        lines.push(`${indent}    <param name="Ease Amount" key="51" value="0" />`);
        lines.push(`${indent}  </filter-video>`);
        lines.push(`${indent}  <filter-audio ref="${AUDIO_CROSSFADE_EFFECT_ID}" name="Audio Crossfade" />`);
        lines.push(`${indent}  <metadata><md key="com.framekit.id" value="${xmlEscape(element.id)}" /><md key="com.framekit.transition-kind" value="cross-dissolve" /><md key="com.framekit.before" value="${xmlEscape(element.beforeId!)}" /><md key="com.framekit.after" value="${xmlEscape(element.afterId!)}" /></metadata>`);
        lines.push(`${indent}</transition>`);
        continue;
      }
      if (element.kind === "marker") {
        lines.push(`${indent}<marker ${attributes.join(" ")} />`);
        continue;
      }
      lines.push(`${indent}<${element.kind} ${attributes.join(" ")}>`);
      if (element.kind === "title" && titleFont) {
        const styleId = `title-style-${++titleStyleNumber}`;
        lines.push(`${indent}  <text><text-style ref="${styleId}">${xmlEscape(element.text ?? "")}</text-style></text>`);
        lines.push(`${indent}  <text-style-def id="${styleId}"><text-style font="${xmlEscape(titleFont.family)}" fontFace="${xmlEscape(titleFont.style)}" fontSize="63" alignment="center" /></text-style-def>`);
      } else if (element.kind === "title" || element.kind === "caption") {
        lines.push(`${indent}  <text>${xmlEscape(element.text ?? "")}</text>`);
      }
      if (element.kind === "title" && element.position) {
        if (!dimensions) throw new Error("FCPXML_TITLE_POSITION_DIMENSIONS_UNAVAILABLE: positioned titles require an explicit project video format");
        const formatPercent = (value: number) => String(Number(value.toFixed(6)));
        const x = formatPercent(element.position.x * 50 * dimensions.width / dimensions.height);
        const y = formatPercent(element.position.y * 50);
        lines.push(`${indent}  <adjust-transform position="${x} ${y}" />`);
      }
      if (element.overlay) {
        if (!dimensions) throw new Error("FCPXML_OVERLAY_DIMENSIONS_UNAVAILABLE");
        const { positionX = 0, positionY = 0, scaleX, scaleY } = element.overlay;
        const percent = (pixels: number) => Number((pixels * 100 / dimensions.height).toFixed(8));
        lines.push(`${indent}  <adjust-conform type="none" />`);
        lines.push(`${indent}  <adjust-transform position="${percent(positionX)} ${percent(positionY)}" scale="${scaleX} ${scaleY}" />`);
      }
      if (element.gainDb !== undefined) {
        lines.push(`${indent}  <adjust-volume amount="${formatDb(element.gainDb, element.id)}" />`);
      }
      render(element.id, `${indent}  `);
      if (element.kind === "caption") {
        lines.push(`${indent}  <note>com.framekit.id:${xmlEscape(element.id)}</note>`);
      } else {
        const fontMetadata = element.kind === "title" && titleFont
          ? `<md key="com.framekit.title-font-sha256" value="${titleFont.digest}" /><md key="com.framekit.title-font-postscript" value="${xmlEscape(titleFont.postscriptName)}" />`
          : "";
        lines.push(`${indent}  <metadata><md key="com.framekit.id" value="${xmlEscape(element.id)}" />${fontMetadata}</metadata>`);
      }
      lines.push(`${indent}</${element.kind}>`);
    }
  };
  render(undefined, "            ");
  if (rendered.size !== elements.length) {
    const missing = elements.find(({ id }) => !rendered.has(id));
    throw new Error(`FCPXML_CYCLIC_ATTACHMENT: ${missing?.id ?? "unknown"}`);
  }
  return lines;
}

function compareTimedItems(left: { id: string; startTime: { value: string; timescale: string }; lane?: number }, right: { id: string; startTime: { value: string; timescale: string }; lane?: number }): number {
  const difference = compareExactTimes(left.startTime, right.startTime);
  if (difference !== 0) return difference;
  if ((left.lane ?? 0) !== (right.lane ?? 0)) return (left.lane ?? 0) - (right.lane ?? 0);
  return 0;
}

function addExactTimes(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): { value: string; timescale: string } {
  const leftValue = parseExactRational(left);
  const rightValue = parseExactRational(right);
  return {
    value: (leftValue.value * rightValue.timescale + rightValue.value * leftValue.timescale).toString(),
    timescale: (leftValue.timescale * rightValue.timescale).toString(),
  };
}

function compareExactTimes(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): number {
  const leftTime = parseExactRational(left);
  const rightTime = parseExactRational(right);
  const difference = leftTime.value * rightTime.timescale - rightTime.value * leftTime.timescale;
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

function formatRational(value: { value: string; timescale: string }, field: string): string {
  const parsed = parseExactRational(value);
  if (parsed.value < 0n) throw new Error(`FCPXML_INVALID_TIME: ${field} cannot be negative`);
  const divisor = greatestCommonDivisor(parsed.value, parsed.timescale);
  const numerator = parsed.value / divisor;
  const denominator = parsed.timescale / divisor;
  return denominator === 1n ? `${numerator}s` : `${numerator}/${denominator}s`;
}

function subtractRational(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
  field: string,
): { value: string; timescale: string } {
  const leftParts = parseExactRational(left);
  const rightParts = parseExactRational(right);
  const numerator = leftParts.value * rightParts.timescale - rightParts.value * leftParts.timescale;
  if (numerator < 0n) throw new Error(`FCPXML_INVALID_TIME: ${field} precedes its attachment target`);
  const denominator = leftParts.timescale * rightParts.timescale;
  const divisor = greatestCommonDivisor(numerator, denominator);
  return { value: String(numerator / divisor), timescale: String(denominator / divisor) };
}

function formatDb(value: number, id: string): string {
  if (!Number.isFinite(value)) throw new Error(`FCPXML_INVALID_GAIN: ${id}`);
  return `${Object.is(value, -0) ? 0 : value}dB`;
}

function safeId(value: string): string {
  let result = "";
  let pendingSeparator = false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const isAllowed = code >= 0x30 && code <= 0x39
      || code >= 0x41 && code <= 0x5a
      || code >= 0x61 && code <= 0x7a
      || character === "_"
      || character === "-";
    if (!isAllowed) {
      if (result.length > 0) pendingSeparator = true;
      continue;
    }
    if (pendingSeparator) result += "-";
    result += character;
    pendingSeparator = false;
  }
  let start = 0;
  let end = result.length;
  while (start < end && result[start] === "-") start += 1;
  while (end > start && result[end - 1] === "-") end -= 1;
  const trimmed = result.slice(start, end);
  return trimmed.length > 0 ? trimmed : `id-${shortHash(value)}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a || 1n;
}

function parseExactRational(value: { value: string; timescale: string }): { value: bigint; timescale: bigint } {
  if (!/^-?\d+$/.test(value.value) || !/^\d+$/.test(value.timescale)) {
    throw new Error("FCPXML_INVALID_TIME: rational time requires integer value and timescale");
  }
  const timescale = BigInt(value.timescale);
  if (timescale <= 0n) throw new Error("FCPXML_INVALID_TIME: rational timescale must be positive");
  return { value: BigInt(value.value), timescale };
}

function xmlEscape(value: string): string {
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value)) {
    throw new Error("FCPXML_INVALID: text contains an illegal XML character");
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`FCPXML_TARGET_BINDING_INVALID: ${field} must be non-empty`);
}
