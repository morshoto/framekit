import { resolveDucking, type MusicDucking } from "../audio/ducking.js";
import { createHash } from "node:crypto";
import type { ContextRevision, RationalTime } from "../domain/primitives.js";
import type { MediaContext } from "../domain/media.js";
import type { ProjectSnapshot, StoryElement } from "../domain/project.js";
import { addRationalTimes } from "./rational-time.js";
import { parseRational } from "./rational-time.js";
import { subtractRationalTimes } from "./rational-time.js";
import { reconcileTimelineIr, type TimelineReconciliationResult } from "./drift-reconciliation.js";

export const TIMELINE_IR_SCHEMA_VERSION = 1 as const;

export type TimelineIrRole = "video" | "audio" | "music" | "title";
export type TimelineIrResourceKind = "video" | "audio" | "image" | "unknown";
export type TimelineIrBindingKind = "project" | "sequence" | "resource" | "occurrence" | "story-element";

/** Provider identity is kept at the edge of the IR, not in core timeline fields. */
export interface TimelineIrBinding {
  provider: string;
  kind: TimelineIrBindingKind;
  identity: string;
}

export interface TimelineIrProvider {
  id: string;
  version?: string;
}

export interface TimelineIrResource {
  id: string;
  name: string;
  mediaKind: TimelineIrResourceKind;
  source?: string;
  sourceKind?: "local-file";
  sourceDigest?: string;
  /** Exact source-coordinate bounds supplied by the snapshot provider. */
  sourceRange?: { start: RationalTime; duration: RationalTime };
  metadata?: TimelineIrMediaMetadata;
  binding?: TimelineIrBinding;
}

export interface TimelineIrMediaMetadata {
  /** Static PNG or JPEG. The occurrence supplies the display duration. */
  stillImage?: true;
  durationTime: RationalTime;
  streams: TimelineIrMediaStream[];
}

export interface TimelineIrMediaStream {
  kind: "video" | "audio";
  codec?: string;
  width?: number;
  height?: number;
  frameRate?: RationalTime;
  color?: { primaries?: string; transfer?: string; matrix?: string; range?: string };
  sourceRange?: { start: RationalTime; duration: RationalTime };
  sampleRate?: number;
  channels?: number;
}

export interface TimelineIrTransform {
  /** Multipliers relative to the source media's untransformed dimensions. */
  scaleX: number;
  scaleY: number;
  /** Timeline-pixel offsets from the output canvas center; +x is right and +y is up. */
  positionX?: number;
  positionY?: number;
  /** Counter-clockwise rotation in degrees around the media center. */
  rotationDegrees?: number;
}

export interface TimelineIrOccurrence {
  id: string;
  name: string;
  startTime: RationalTime;
  durationTime: RationalTime;
  sourceStartTime?: RationalTime;
  track: number;
  role?: TimelineIrRole;
  nativeAudioRole?: string;
  mediaId?: string;
  gainDb?: number;
  ducking?: MusicDucking;
  fadeIn?: number;
  fadeOut?: number;
  enabled?: boolean;
  transform?: TimelineIrTransform;
  attachedTo?: string;
  binding?: TimelineIrBinding;
}

export interface TimelineIrStoryElement {
  id: string;
  kind: string;
  startTime: RationalTime;
  durationTime: RationalTime;
  lane?: number;
  occurrenceId?: string;
  text?: string;
  attachedTo?: string;
  binding?: TimelineIrBinding;
}

export interface TimelineIrMarker {
  id: string;
  name: string;
  startTime: RationalTime;
  durationTime: RationalTime;
}

export interface TimelineIrTitleStyle {
  fontFamily?: string;
  fontSize?: number;
  color?: string;
  backgroundColor?: string;
  alignment?: "left" | "center" | "right";
}

/** Identity of the exact font asset selected for a basic editable title. */
export interface TimelineIrTitleFont {
  family: string;
  style: string;
  postscriptName: string;
  digest: string;
}

export interface BrandKit {
  titleStyle: { fontSize: number; color: string; backgroundColor?: string; alignment?: TimelineIrTitleStyle["alignment"] };
  font: TimelineIrTitleFont;
  logo?: { mediaId: string; sourceDigest: string; transform: TimelineIrTransform };
}

export interface TimelineIrTitle {
  id: string;
  text: string;
  startTime: RationalTime;
  durationTime: RationalTime;
  /** Connected/overlay lane; zero is reserved for the primary storyline. */
  lane: number;
  font?: TimelineIrTitleFont;
  style?: TimelineIrTitleStyle;
  /** Normalized output coordinates in the centered canvas space: x and y are in [-1, 1], +x is right, and +y is up. */
  position?: { x: number; y: number };
}

export interface TimelineIrTransition {
  id: string;
  kind: "cross-dissolve";
  beforeOccurrenceId: string;
  afterOccurrenceId: string;
  durationTime: RationalTime;
}

export interface TimelineIrCaption {
  id: string;
  text: string;
  startTime: RationalTime;
  durationTime: RationalTime;
}

export interface TimelineIr {
  schemaVersion: typeof TIMELINE_IR_SCHEMA_VERSION;
  project: {
    brandKit?: BrandKit;
    id: string;
    name: string;
    binding?: TimelineIrBinding;
  };
  sequence: {
    id: string;
    name: string;
    durationTime: RationalTime;
    /** Explicit source timecode origin; absence is not a zero-origin assertion. */
    timecodeStart?: RationalTime;
    /** Provider-supplied origin for the sequence-coordinate frame grid. */
    frameGridOrigin?: RationalTime;
    frameDuration: RationalTime;
    occurrences: TimelineIrOccurrence[];
    storyElements: TimelineIrStoryElement[];
    markers: TimelineIrMarker[];
    captions: TimelineIrCaption[];
    titles?: TimelineIrTitle[];
    transitions?: TimelineIrTransition[];
    binding?: TimelineIrBinding;
  };
  resources: TimelineIrResource[];
  revision: ContextRevision;
}

export type TimelineIrEditOperation =
  | { type: "set-brand-kit"; kit: BrandKit | null }
  | { type: "add-brand-logo"; id: string; attachedTo: string; track: number; startTime: RationalTime; durationTime: RationalTime; transform?: TimelineIrTransform }
  | { type: "insert-occurrence"; occurrence: TimelineIrOccurrence; placement?: "append" | "insert" }
  | { type: "rename-occurrence"; occurrenceId: string; name: string }
  | { type: "trim-occurrence"; occurrenceId: string; sourceStartTime?: RationalTime; durationTime: RationalTime }
  | { type: "move-occurrence"; occurrenceId: string; startTime: RationalTime; track?: number }
  | { type: "split-occurrence"; occurrenceId: string; splitOffsetTime: RationalTime; newOccurrenceId: string }
  | { type: "set-gain"; occurrenceId: string; gainDb: number }
  | { type: "set-transform"; occurrenceId: string; transform: TimelineIrTransform }
  | { type: "remove-occurrence"; occurrenceId: string }
  | { type: "add-marker"; marker: TimelineIrMarker }
  | { type: "add-title"; title: TimelineIrTitle }
  | { type: "remove-title"; titleId: string }
  | { type: "add-transition"; transition: TimelineIrTransition }
  | { type: "remove-transition"; transitionId: string };

export type EditingSessionState =
  | "clean"
  | "dirty"
  | "possibly_stale"
  | "conflicted"
  | "rebased"
  | "waiting_for_materialization";

export interface EditingSessionDocument {
  schemaVersion: typeof TIMELINE_IR_SCHEMA_VERSION;
  provider?: TimelineIrProvider;
  base: TimelineIr;
  desired: TimelineIr;
  state: EditingSessionState;
  observation?: EditingSessionObservation;
}

export interface EditingSessionObservation {
  backend: string;
  sourceId: string;
  databaseKind: string;
  digest: string;
  schemaVersion: number;
  observedAt: string;
  canonical: false;
  coverageComplete: false;
}

export interface EditingSessionCreateOptions {
  base: TimelineIr;
  provider?: TimelineIrProvider;
  clock?: () => string;
}

export interface TimelineIrPreview {
  baseRevision: ContextRevision;
  before: TimelineIr;
  after: TimelineIr;
  operations: TimelineIrEditOperation[];
  brandKitChanged?: true;
  changedOccurrenceIds: string[];
  changedMarkerIds: string[];
  changedTitleIds: string[];
  changedTransitionIds: string[];
  state: EditingSessionState;
}

export interface EditingSessionApplyResult extends TimelineIrPreview {
  state: "dirty" | "possibly_stale" | "conflicted" | "rebased" | "waiting_for_materialization" | "clean";
}

export class EditingSession {
  private readonly value: EditingSessionDocument;
  private readonly clock: () => string;

  private constructor(document: EditingSessionDocument, clock?: () => string) {
    validateEditingSessionDocument(document);
    this.value = structuredClone(document);
    this.clock = clock ?? (() => new Date().toISOString());
  }

  public static create(options: EditingSessionCreateOptions): EditingSession {
    validateTimelineIr(options.base);
    const base = structuredClone(options.base);
    return new EditingSession({
      schemaVersion: TIMELINE_IR_SCHEMA_VERSION,
      ...(options.provider ? { provider: { ...options.provider } } : {}),
      base,
      desired: structuredClone(base),
      state: "clean",
    }, options.clock);
  }

  public static fromJSON(input: string | unknown, clock?: () => string): EditingSession {
    let value: unknown;
    try {
      value = typeof input === "string" ? JSON.parse(input) : input;
    } catch (error) {
      throw new Error(`TIMELINE_IR_INVALID: session JSON is malformed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const document = asRecord(value);
    if (!document) throw new Error("TIMELINE_IR_INVALID: session must be an object");
    validateEditingSessionDocument(document as unknown as EditingSessionDocument);
    return new EditingSession(document as unknown as EditingSessionDocument, clock);
  }

  public document(): EditingSessionDocument {
    return structuredClone(this.value);
  }

  public base(): TimelineIr {
    return structuredClone(this.value.base);
  }

  public desired(): TimelineIr {
    return structuredClone(this.value.desired);
  }

  public state(): EditingSessionState {
    return this.value.state;
  }

  public serialize(): string {
    return stableJson(this.value);
  }

  public observeProviderRevision(providerRevision: ContextRevision): "unchanged" | "changed" {
    if (sameRevision(this.value.base.revision, providerRevision)) return "unchanged";
    if (this.value.state !== "conflicted") this.value.state = "possibly_stale";
    return "changed";
  }

  public preview(
    operations: TimelineIrEditOperation[],
    expectedRevision: ContextRevision = this.value.desired.revision,
  ): TimelineIrPreview {
    this.assertEditable();
    assertRevision(this.value.desired.revision, expectedRevision);
    const before = structuredClone(this.value.desired);
    const after = this.nextTimeline(before, operations);
    const changed = changedIds(before, after);
    return {
      baseRevision: this.value.base.revision,
      before,
      after,
      operations: structuredClone(operations),
      ...changed,
      state: changedTimelineElements(changed) ? editState(this.value.state) : this.value.state,
    };
  }

  public apply(
    operations: TimelineIrEditOperation[],
    expectedRevision: ContextRevision = this.value.desired.revision,
  ): EditingSessionApplyResult {
    const preview = this.preview(operations, expectedRevision);
    this.value.desired = preview.after;
    if (changedTimelineElements(preview)) {
      this.value.desired.revision = nextRevision(preview.after, this.value.desired.revision, this.clock());
      this.value.state = editState(this.value.state);
      preview.after = structuredClone(this.value.desired);
      preview.state = this.value.state;
    }
    return {
      ...preview,
      state: this.value.state,
    };
  }

  public assertMaterializationReady(providerRevision: ContextRevision): void {
    if (!sameRevision(this.value.base.revision, providerRevision)) {
      this.value.state = "possibly_stale";
      throw new Error("RECONCILIATION_REQUIRED: provider revision changed before materialization");
    }
    if (this.value.state === "possibly_stale" || this.value.state === "conflicted") {
      throw new Error("RECONCILIATION_REQUIRED: session must be reconciled before materialization");
    }
  }

  public reconcile(providerState: TimelineIr): TimelineReconciliationResult {
    if (!sameRevision(this.value.base.revision, providerState.revision)) this.value.state = "possibly_stale";
    const result = reconcileTimelineIr({ base: this.value.base, ours: this.value.desired, theirs: providerState });
    if (result.status === "conflicted") {
      this.value.state = "conflicted";
      return result;
    }
    this.value.base = structuredClone(providerState);
    this.value.desired = structuredClone(result.merged);
    if (timelineIrDigest(this.value.desired) !== timelineIrDigest(this.value.base)) {
      const previous = this.value.desired.revision.sequence >= providerState.revision.sequence
        ? this.value.desired.revision
        : providerState.revision;
      this.value.desired.revision = nextRevision(this.value.desired, previous, this.clock());
    } else {
      this.value.desired = structuredClone(providerState);
    }
    this.value.state = "rebased";
    return result;
  }

  public markPossiblyStale(): void {
    this.value.state = "possibly_stale";
  }

  public bindObservation(observation: EditingSessionObservation): "observed" | "unchanged" | "changed" {
    const previous = this.value.observation;
    if (previous && previous.sourceId !== observation.sourceId) {
      throw new Error("SESSION_OBSERVATION_SOURCE_MISMATCH: observation source changed");
    }
    this.value.observation = structuredClone(observation);
    if (!previous) return "observed";
    if (previous.digest === observation.digest && previous.schemaVersion === observation.schemaVersion) return "unchanged";
    this.value.state = "possibly_stale";
    return "changed";
  }

  public markConflicted(): void {
    this.value.state = "conflicted";
  }

  public markRebased(): void {
    this.value.state = "rebased";
  }

  public markWaitingForMaterialization(): void {
    this.value.state = "waiting_for_materialization";
  }

  public markClean(): void {
    this.value.state = timelineIrDigest(this.value.base) === timelineIrDigest(this.value.desired) ? "clean" : "dirty";
  }

  private nextTimeline(before: TimelineIr, operations: TimelineIrEditOperation[]): TimelineIr {
    const after = structuredClone(before);
    for (const operation of operations) applyOperation(after, operation, before);
    validateTimelineIr(after);
    return after;
  }

  private assertEditable(): void {
    if (this.value.state === "possibly_stale" || this.value.state === "conflicted") {
      throw new Error("RECONCILIATION_REQUIRED: session must be reconciled before editing");
    }
  }
}

export function createTimelineIrFromProjectSnapshot(
  snapshot: ProjectSnapshot,
  provider?: TimelineIrProvider,
): TimelineIr {
  const binding = provider ? (kind: TimelineIrBindingKind, identity: string): TimelineIrBinding => ({
    provider: provider.id,
    kind,
    identity,
  }) : undefined;
  const resources = snapshot.media.map((media) => ({
    id: media.mediaId,
    name: sourceName(media.source, media.mediaId),
    mediaKind: media.mediaKind ?? "unknown",
    source: media.source,
    ...(media.sourceDigest ? { sourceDigest: media.sourceDigest } : {}),
    ...(media.sourceRange !== undefined ? { sourceRange: structuredClone(media.sourceRange) } : {}),
    ...(binding ? { binding: binding("resource", media.mediaId) } : {}),
  } satisfies TimelineIrResource));
  const occurrences = snapshot.timeline.clips.map((clip) => ({
    id: clip.id,
    name: clip.name,
    startTime: normalizeRationalTime(clip.startTime),
    durationTime: normalizeRationalTime(clip.durationTime),
    ...(clip.sourceStartTime ? { sourceStartTime: normalizeRationalTime(clip.sourceStartTime) } : {}),
    track: clip.track,
    ...(clip.role ? { role: clip.role } : {}),
    ...(clip.nativeAudioRole ? { nativeAudioRole: clip.nativeAudioRole } : {}),
    ...(clip.mediaId ? { mediaId: clip.mediaId } : {}),
    ...(clip.gainDb !== undefined ? { gainDb: clip.gainDb } : {}),
    ...(clip.scale !== undefined || clip.position ? {
      transform: {
        scaleX: clip.scale ?? 1,
        scaleY: clip.scale ?? 1,
        ...(clip.position ? { positionX: clip.position.x, positionY: clip.position.y } : {}),
      },
    } : {}),
    ...(clip.fadeIn !== undefined ? { fadeIn: clip.fadeIn } : {}),
    ...(clip.fadeOut !== undefined ? { fadeOut: clip.fadeOut } : {}),
    ...(clip.enabled !== undefined ? { enabled: clip.enabled } : {}),
    ...(clip.attachedTo ? { attachedTo: clip.attachedTo } : {}),
    ...(binding ? { binding: binding("occurrence", clip.id) } : {}),
  } satisfies TimelineIrOccurrence));
  const canonicalTransitions: TimelineIrTransition[] = [];
  const usedIncoming = new Set<string>();
  const adjustedBefore = new Set<string>();
  for (const element of snapshot.timeline.storyElements) {
    if (!element.transitionKind) continue;
    const before = occurrences.find((item) => item.id === element.beforeClipId);
    const after = occurrences.find((item) => item.id === element.afterClipId);
    const start = requiredRational(element.startTime, `transition ${element.id} startTime`);
    const duration = requiredRational(element.durationTime, `transition ${element.id} durationTime`);
    const frame = requiredRational(snapshot.timeline.frameDuration, "timeline frameDuration");
    const frameNumerator = BigInt(duration.value) * BigInt(frame.timescale);
    const frameDenominator = BigInt(duration.timescale) * BigInt(frame.value);
    if (frameDenominator <= 0n || frameNumerator <= 0n || frameNumerator % frameDenominator !== 0n) {
      throw new Error(`TIMELINE_IR_INVALID: transition ${element.id} duration is not frame aligned`);
    }
    const halfDuration = { value: ((frameNumerator / frameDenominator / 2n) * BigInt(frame.value)).toString(), timescale: frame.timescale };
    const midpoint = addRationalTimes(start, subtractRationalTimes(duration, halfDuration, "TIMELINE_IR_INVALID"));
    if (element.kind !== "transition" || element.transitionKind !== "cross-dissolve" || !before || !after || before.id === after.id || usedIncoming.has(after.id) || before.track !== 0 || after.track !== 0 || before.role !== undefined && before.role !== "video" || after.role !== undefined && after.role !== "video" || !after.sourceStartTime || compareRational(after.sourceStartTime, { value: "0", timescale: "1" }) < 0 || compareRational(duration, { value: "0", timescale: "1" }) <= 0 || compareRational(after.startTime, midpoint) !== 0 || compareRational(before.startTime, start) > 0 || compareRational(addRationalTimes(before.startTime, before.durationTime), midpoint) !== 0 || compareRational(after.durationTime, halfDuration) <= 0 || occurrences.some((item) => item.id !== before.id && item.id !== after.id && item.track === 0 && compareRational(item.startTime, before.startTime) > 0 && compareRational(item.startTime, start) <= 0)) {
      throw new Error(`TIMELINE_IR_INVALID: transition ${element.id} metadata does not match the clip timing`);
    }
    usedIncoming.add(after.id);
    adjustedBefore.add(before.id);
    before.durationTime = addRationalTimes(before.durationTime, halfDuration);
    after.startTime = addRationalTimes(after.startTime, halfDuration);
    after.sourceStartTime = addRationalTimes(after.sourceStartTime, halfDuration);
    after.durationTime = subtractRationalTimes(after.durationTime, halfDuration, "TIMELINE_IR_INVALID");
    canonicalTransitions.push({ id: element.id, kind: "cross-dissolve", beforeOccurrenceId: before.id, afterOccurrenceId: after.id, durationTime: duration });
  }
  const storyElements = snapshot.timeline.storyElements.filter((element) => !element.transitionKind).map((element) => {
    const story = storyElementToIr(element, binding);
    const occurrence = (usedIncoming.has(element.id) || adjustedBefore.has(element.id)) && element.kind === "asset-clip"
      ? occurrences.find((item) => item.id === element.id)
      : undefined;
    return occurrence ? { ...story, startTime: occurrence.startTime, durationTime: occurrence.durationTime } : story;
  });
  const markers = snapshot.timeline.markers.map((marker) => ({
    id: marker.id,
    name: marker.name,
    startTime: requiredRational(marker.startTime, `marker ${marker.id} startTime`),
    durationTime: requiredRational(marker.durationTime, `marker ${marker.id} durationTime`),
  }));
  const captions = snapshot.timeline.captions.map((caption) => ({
    id: caption.id,
    text: caption.text,
    startTime: requiredRational(caption.startTime, `caption ${caption.id} startTime`),
    durationTime: requiredRational(caption.durationTime, `caption ${caption.id} durationTime`),
  }));
  return {
    schemaVersion: TIMELINE_IR_SCHEMA_VERSION,
    project: {
      id: snapshot.projectId,
      name: snapshot.projectName,
      ...(binding ? { binding: binding("project", snapshot.projectId) } : {}),
    },
    sequence: {
      id: snapshot.timeline.id,
      name: snapshot.timeline.name,
      durationTime: requiredRational(snapshot.timeline.durationTime, "timeline durationTime"),
      ...(snapshot.timeline.timecodeStart ? { timecodeStart: normalizeRationalTime(snapshot.timeline.timecodeStart) } : {}),
      ...(snapshot.timeline.frameGridOrigin ? { frameGridOrigin: normalizeRationalTime(snapshot.timeline.frameGridOrigin) } : {}),
      frameDuration: requiredRational(snapshot.timeline.frameDuration, "timeline frameDuration"),
      occurrences,
      storyElements,
      ...(canonicalTransitions.length ? { transitions: canonicalTransitions } : {}),
      markers,
      captions,
      ...(binding ? { binding: binding("sequence", snapshot.timeline.id) } : {}),
    },
    resources,
    revision: structuredClone(snapshot.revision),
  };
}

export function validateTimelineIr(timeline: TimelineIr): void {
  if (!timeline || typeof timeline !== "object" || timeline.schemaVersion !== TIMELINE_IR_SCHEMA_VERSION) {
    throw new Error("TIMELINE_IR_INVALID: schemaVersion must be 1");
  }
  if (!timeline.project || typeof timeline.project !== "object") throw new Error("TIMELINE_IR_INVALID: project is required");
  if (!timeline.sequence || typeof timeline.sequence !== "object") throw new Error("TIMELINE_IR_INVALID: sequence is required");
  if (!Array.isArray(timeline.resources)) throw new Error("TIMELINE_IR_INVALID: resources must be an array");
  if (!Array.isArray(timeline.sequence.occurrences)) throw new Error("TIMELINE_IR_INVALID: occurrences must be an array");
  if (!Array.isArray(timeline.sequence.storyElements)) throw new Error("TIMELINE_IR_INVALID: storyElements must be an array");
  if (!Array.isArray(timeline.sequence.markers)) throw new Error("TIMELINE_IR_INVALID: markers must be an array");
  if (!Array.isArray(timeline.sequence.captions)) throw new Error("TIMELINE_IR_INVALID: captions must be an array");
  if (timeline.sequence.titles !== undefined && !Array.isArray(timeline.sequence.titles)) throw new Error("TIMELINE_IR_INVALID: titles must be an array");
  if (timeline.sequence.transitions !== undefined && !Array.isArray(timeline.sequence.transitions)) throw new Error("TIMELINE_IR_INVALID: transitions must be an array");
  requireText(timeline.project?.id, "project.id");
  requireText(timeline.project?.name, "project.name");
  requireText(timeline.sequence?.id, "sequence.id");
  requireText(timeline.sequence?.name, "sequence.name");
  validateRational(timeline.sequence.durationTime, "sequence.durationTime", false);
  if (timeline.sequence.timecodeStart) parseRational(timeline.sequence.timecodeStart, "TIMELINE_IR_INVALID");
  if (timeline.sequence.frameGridOrigin) parseRational(timeline.sequence.frameGridOrigin, "TIMELINE_IR_INVALID");
  validateRational(timeline.sequence.frameDuration, "sequence.frameDuration", true);
  validateRevision(timeline.revision);
  validateBinding(timeline.project.binding, "project.binding");
  validateBinding(timeline.sequence.binding, "sequence.binding");

  requireObjectEntries(timeline.resources, "resource");
  const resourceIds = uniqueIds(timeline.resources.map((resource) => resource.id), "resource");
  for (const resource of timeline.resources) {
    requireText(resource.name, `resource ${resource.id}.name`);
    if (!["video", "audio", "image", "unknown"].includes(resource.mediaKind)) {
      throw new Error(`TIMELINE_IR_INVALID: resource ${resource.id} has unsupported mediaKind`);
    }
    if (resource.sourceKind !== undefined && resource.sourceKind !== "local-file") {
      throw new Error(`TIMELINE_IR_INVALID: resource ${resource.id} has unsupported sourceKind`);
    }
    if (resource.sourceKind === "local-file") {
      requireText(resource.source, `resource ${resource.id}.source`);
      if (typeof resource.sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(resource.sourceDigest)) {
        throw new Error(`TIMELINE_IR_INVALID: resource ${resource.id}.sourceDigest must be a SHA-256 hex digest`);
      }
    }
    if (resource.metadata) validateMediaMetadata(resource.metadata, `resource ${resource.id}.metadata`);
    if ((resource.mediaKind === "image") !== (resource.metadata?.stillImage === true)
        || resource.mediaKind === "image" && (resource.sourceKind !== "local-file" || resource.sourceRange)) {
      throw new Error("TIMELINE_IR_INVALID: image requires registered still metadata without a source range");
    }
    if (resource.sourceRange !== undefined) {
      if (!resource.sourceRange || typeof resource.sourceRange !== "object") throw new Error(`TIMELINE_IR_INVALID: resource ${resource.id} source range is malformed`);
      parseRational(resource.sourceRange.start, "TIMELINE_IR_INVALID");
      validateRational(resource.sourceRange.duration, `resource ${resource.id}.sourceRange.duration`, true);
      if (resource.metadata && compareRational(resource.sourceRange.duration, resource.metadata.durationTime) !== 0) {
        throw new Error(`TIMELINE_IR_INVALID: resource ${resource.id} source range duration conflicts with metadata`);
      }
    }
    validateBinding(resource.binding, `resource ${resource.id}.binding`);
  }
  if (timeline.project.brandKit !== undefined) validateBrandKit(timeline, timeline.project.brandKit);
  requireObjectEntries(timeline.sequence.occurrences, "occurrence");
  const occurrenceIds = uniqueIds(timeline.sequence.occurrences.map((occurrence) => occurrence.id), "occurrence");
  for (const occurrence of timeline.sequence.occurrences) {
    requireText(occurrence.name, `occurrence ${occurrence.id}.name`);
    validateRational(occurrence.startTime, `occurrence ${occurrence.id}.startTime`, false);
    validateRational(occurrence.durationTime, `occurrence ${occurrence.id}.durationTime`, true);
    if (!Number.isInteger(occurrence.track) || occurrence.track < 0) {
      throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id}.track must be a non-negative integer`);
    }
    if (occurrence.mediaId && !resourceIds.has(occurrence.mediaId)) {
      throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id} references unknown resource ${occurrence.mediaId}`);
    }
    if (occurrence.attachedTo && !occurrenceIds.has(occurrence.attachedTo)) {
      throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id} references unknown attachment ${occurrence.attachedTo}`);
    }
    if (occurrence.sourceStartTime) validateRational(occurrence.sourceStartTime, `occurrence ${occurrence.id}.sourceStartTime`, false);
    const resource = occurrence.mediaId ? timeline.resources.find(({ id }) => id === occurrence.mediaId) : undefined;
    if (resource?.mediaKind === "image" || isVisualOverlay(occurrence) && resource?.sourceKind === "local-file") {
      validateOverlay(timeline, occurrence, resource);
    }
    if (resource?.mediaKind === "image") {
      if (occurrence.sourceStartTime && BigInt(occurrence.sourceStartTime.value) !== 0n) {
        throw new Error("TIMELINE_IR_INVALID: still images have no source offset");
      }
    } else if (resource?.sourceRange || resource?.metadata) {
      const sourceStartTime = occurrence.sourceStartTime ?? { value: "0", timescale: "1" };
      const sourceEndTime = addRationalTimes(sourceStartTime, occurrence.durationTime, "TIMELINE_IR_INVALID");
      const lower = resource.sourceRange?.start ?? { value: "0", timescale: "1" };
      const upper = resource.sourceRange ? addRationalTimes(lower, resource.sourceRange.duration, "TIMELINE_IR_INVALID") : resource.metadata!.durationTime;
      if (compareRational(sourceStartTime, lower) < 0 || compareRational(sourceEndTime, upper) > 0) {
        throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id} source range exceeds resource ${resource.id}`);
      }
    }
    if (occurrence.nativeAudioRole !== undefined && (
      typeof occurrence.nativeAudioRole !== "string"
      || !/^dialogue(?:\.[^.]+)?$/.test(occurrence.nativeAudioRole)
      || /[\t\r\n]/.test(occurrence.nativeAudioRole)
      || occurrence.role === "music"
      || occurrence.role === "title"
    )) {
      throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id}.nativeAudioRole is unsupported or inconsistent`);
    }
    if (occurrence.ducking !== undefined) resolveDucking(timeline, occurrence);
    if (occurrence.gainDb !== undefined && !Number.isFinite(occurrence.gainDb)) throw new Error(`TIMELINE_IR_INVALID: occurrence ${occurrence.id}.gainDb must be finite`);
    if (occurrence.transform) validateTransform(occurrence.transform, `occurrence ${occurrence.id}.transform`);
    validateBinding(occurrence.binding, `occurrence ${occurrence.id}.binding`);
  }
  requireObjectEntries(timeline.sequence.storyElements, "story element");
  uniqueIds(timeline.sequence.storyElements.map((element) => element.id), "story element");
  for (const element of timeline.sequence.storyElements) {
    requireText(element.kind, `story element ${element.id}.kind`);
    validateRational(element.startTime, `story element ${element.id}.startTime`, false);
    validateRational(element.durationTime, `story element ${element.id}.durationTime`, true);
    if (element.occurrenceId && !occurrenceIds.has(element.occurrenceId)) throw new Error(`TIMELINE_IR_INVALID: story element ${element.id} references unknown occurrence`);
    validateBinding(element.binding, `story element ${element.id}.binding`);
  }
  requireObjectEntries(timeline.sequence.markers, "marker");
  uniqueIds(timeline.sequence.markers.map((marker) => marker.id), "marker");
  for (const marker of timeline.sequence.markers) {
    requireText(marker.name, `marker ${marker.id}.name`);
    validateRational(marker.startTime, `marker ${marker.id}.startTime`, false);
    validateRational(marker.durationTime, `marker ${marker.id}.durationTime`, false);
  }
  requireObjectEntries(timeline.sequence.captions, "caption");
  uniqueIds(timeline.sequence.captions.map((caption) => caption.id), "caption");
  for (const caption of timeline.sequence.captions) {
    requireText(caption.text, `caption ${caption.id}.text`);
    validateRational(caption.startTime, `caption ${caption.id}.startTime`, false);
    validateRational(caption.durationTime, `caption ${caption.id}.durationTime`, false);
  }
  requireObjectEntries(timeline.sequence.titles ?? [], "title");
  uniqueIds((timeline.sequence.titles ?? []).map(({ id }) => id), "title");
  for (const title of timeline.sequence.titles ?? []) validateTitle(title);
  requireObjectEntries(timeline.sequence.transitions ?? [], "transition");
  uniqueIds((timeline.sequence.transitions ?? []).map(({ id }) => id), "transition");
  for (const transition of timeline.sequence.transitions ?? []) validateTransition(timeline, transition);
}

export function validateEditingSessionDocument(document: EditingSessionDocument): void {
  if (!document || typeof document !== "object" || document.schemaVersion !== TIMELINE_IR_SCHEMA_VERSION) {
    throw new Error("TIMELINE_IR_INVALID: session schemaVersion must be 1");
  }
  if (document.provider) {
    requireText(document.provider.id, "provider.id");
    if (document.provider.version !== undefined) requireText(document.provider.version, "provider.version");
  }
  validateTimelineIr(document.base);
  validateTimelineIr(document.desired);
  if (document.base.project.id !== document.desired.project.id || document.base.sequence.id !== document.desired.sequence.id) {
    throw new Error("TIMELINE_IR_INVALID: base and desired targets must match");
  }
  if (!["clean", "dirty", "possibly_stale", "conflicted", "rebased", "waiting_for_materialization"].includes(document.state)) {
    throw new Error("TIMELINE_IR_INVALID: unsupported session state");
  }
  if (document.observation) validateEditingSessionObservation(document.observation);
}

function validateEditingSessionObservation(observation: EditingSessionObservation): void {
  if (!observation.backend || !observation.sourceId || !observation.databaseKind || !observation.digest) {
    throw new Error("TIMELINE_IR_INVALID: session observation identity is incomplete");
  }
  if (!Number.isInteger(observation.schemaVersion) || observation.schemaVersion < 0) {
    throw new Error("TIMELINE_IR_INVALID: session observation schemaVersion must be non-negative");
  }
  if (observation.canonical !== false || observation.coverageComplete !== false) {
    throw new Error("TIMELINE_IR_INVALID: storage observation cannot be canonical or complete");
  }
}

export function isVisualOverlay(item: TimelineIrOccurrence): boolean {
  return item.track > 0 && item.role === "video" && !!item.attachedTo;
}

/** Source-relative scale and center offsets on an integer-pixel output canvas. */
export function overlayRectangle(item: TimelineIrOccurrence, resource: TimelineIrResource, canvas: { width: number; height: number }) {
  const stream = resource.metadata?.streams.find(stream => stream.kind === "video");
  if (!stream?.width || !stream.height) throw new Error("OVERLAY_UNSUPPORTED: missing source dimensions");
  const width = Math.round(stream.width * (item.transform?.scaleX ?? 1));
  const height = Math.round(stream.height * (item.transform?.scaleY ?? 1));
  const x = Math.round((canvas.width - width) / 2 + (item.transform?.positionX ?? 0));
  const y = Math.round((canvas.height - height) / 2 - (item.transform?.positionY ?? 0));
  if (width < 1 || height < 1 || width > 8192 || height > 8192 || x >= canvas.width || y >= canvas.height
      || x + width <= 0 || y + height <= 0) {
    throw new Error("OVERLAY_UNSUPPORTED: dimensions or position outside supported canvas");
  }
  return { x, y, width, height };
}

function validateOverlay(timeline: TimelineIr, item: TimelineIrOccurrence, resource: TimelineIrResource): void {
  const anchor = timeline.sequence.occurrences.find(({ id }) => id === item.attachedTo);
  if (!isVisualOverlay(item) || !anchor || anchor.track !== 0
      || (anchor.role !== undefined && anchor.role !== "video") || item.gainDb !== undefined
      || item.nativeAudioRole !== undefined || item.fadeIn !== undefined || item.fadeOut !== undefined
      || item.transform?.rotationDegrees !== undefined || item.enabled === false) {
    throw new Error("TIMELINE_IR_INVALID: overlays require a positive video lane and a primary anchor without audio or rotation");
  }
  if (resource.mediaKind !== "image" && (resource.mediaKind !== "video" || resource.metadata?.streams.length !== 1
      || resource.metadata.streams[0]?.kind !== "video")) {
    throw new Error("TIMELINE_IR_INVALID: picture-in-picture requires a silent video stream");
  }
  const frame = timeline.sequence.frameDuration;
  if (resource.mediaKind === "video") {
    const rate = resource.metadata?.streams[0]?.frameRate;
    if (!rate || BigInt(rate.value) * BigInt(frame.value) !== BigInt(rate.timescale) * BigInt(frame.timescale)) {
      throw new Error("TIMELINE_IR_INVALID: picture-in-picture requires a matching sequence frame rate");
    }
  }
  const times = [item.startTime, item.durationTime];
  if (item.sourceStartTime) times.push(item.sourceStartTime);
  for (const time of times) {
    if ((BigInt(time.value) * BigInt(frame.timescale)) % (BigInt(time.timescale) * BigInt(frame.value)) !== 0n) {
      throw new Error("TIMELINE_IR_INVALID: overlay must be frame aligned");
    }
  }
  const end = addRationalTimes(item.startTime, item.durationTime);
  if (compareRational(item.startTime, anchor.startTime) < 0
      || compareRational(end, addRationalTimes(anchor.startTime, anchor.durationTime)) > 0
      || compareRational(end, timeline.sequence.durationTime) > 0) {
    throw new Error("TIMELINE_IR_INVALID: overlay outside its primary anchor");
  }
  if (timeline.sequence.occurrences.some(other => other.id !== item.id && other.track === item.track
      && compareRational(other.startTime, end) < 0
      && compareRational(item.startTime, addRationalTimes(other.startTime, other.durationTime)) < 0)) {
    throw new Error("TIMELINE_IR_INVALID: overlapping occurrences on the same overlay lane");
  }
}

function validateMediaMetadata(metadata: TimelineIrMediaMetadata, field: string): void {
  if (!metadata || typeof metadata !== "object") throw new Error(`TIMELINE_IR_INVALID: ${field} must be an object`);
  validateRational(metadata.durationTime, `${field}.durationTime`, !metadata.stillImage);
  if (!Array.isArray(metadata.streams) || metadata.streams.length === 0) {
    throw new Error(`TIMELINE_IR_INVALID: ${field}.streams must be non-empty`);
  }
  if (metadata.stillImage !== undefined) {
    const [image] = metadata.streams;
    if (metadata.stillImage !== true || metadata.streams.length !== 1 || image?.kind !== "video"
        || !["png", "mjpeg"].includes(image.codec ?? "") || !image.width || !image.height
        || image.frameRate || image.sourceRange || BigInt(metadata.durationTime.value) !== 0n) {
      throw new Error("TIMELINE_IR_INVALID: invalid still metadata");
    }
  }
  for (const [index, stream] of metadata.streams.entries()) {
    const streamField = `${field}.streams[${index}]`;
    if (!stream || (stream.kind !== "video" && stream.kind !== "audio")) {
      throw new Error(`TIMELINE_IR_INVALID: ${streamField}.kind is unsupported`);
    }
    if (stream.sourceRange) {
      validateRational(stream.sourceRange.start, `${streamField}.sourceRange.start`, false);
      validateRational(stream.sourceRange.duration, `${streamField}.sourceRange.duration`, true);
    }
    if (stream.codec !== undefined) requireText(stream.codec, `${streamField}.codec`);
    if (stream.color !== undefined) {
      if (stream.kind !== "video" || !stream.color || typeof stream.color !== "object" || Array.isArray(stream.color)) {
        throw new Error(`TIMELINE_IR_INVALID: ${streamField}.color must be a video color object`);
      }
      for (const key of ["primaries", "transfer", "matrix", "range"] as const) {
        if (stream.color[key] !== undefined) requireText(stream.color[key], `${streamField}.color.${key}`);
      }
    }
    if (stream.kind === "video") {
      if ((stream.width === undefined) !== (stream.height === undefined)) {
        throw new Error(`TIMELINE_IR_INVALID: ${streamField}.width and height must be provided together`);
      }
      if (stream.width !== undefined && stream.height !== undefined) {
        requirePositiveInteger(stream.width, `${streamField}.width`);
        requirePositiveInteger(stream.height, `${streamField}.height`);
      }
      if (metadata.stillImage) continue;
      if (!stream.frameRate) throw new Error(`TIMELINE_IR_INVALID: ${streamField}.frameRate is required`);
      validateRational(stream.frameRate, `${streamField}.frameRate`, true);
    } else {
      requirePositiveInteger(stream.sampleRate, `${streamField}.sampleRate`);
      requirePositiveInteger(stream.channels, `${streamField}.channels`);
    }
  }
}

export function timelineIrDigest(timeline: TimelineIr): string {
  const content = structuredClone(timeline);
  delete (content as Partial<TimelineIr>).revision;
  return createHash("sha256").update(stableJson(content)).digest("hex");
}

function applyOperation(timeline: TimelineIr, operation: TimelineIrEditOperation, before?: TimelineIr): void {
  const occurrenceId = "occurrenceId" in operation ? operation.occurrenceId : undefined;
  const occurrence = occurrenceId ? timeline.sequence.occurrences.find(({ id }) => id === occurrenceId) : undefined;
  if (![
    "add-marker",
    "set-brand-kit",
    "add-brand-logo",
    "insert-occurrence",
    "add-title",
    "remove-title",
    "add-transition",
    "remove-transition",
  ].includes(operation.type) && !occurrence) {
    throw new Error(`TIMELINE_IR_OPERATION_INVALID: occurrence not found: ${occurrenceId}`);
  }
  switch (operation.type) {
    case "set-brand-kit": {
      if (operation.kit === null) delete timeline.project.brandKit;
      else {
        validateBrandKit(timeline, operation.kit);
        timeline.project.brandKit = structuredClone(operation.kit);
      }
      return;
    }
    case "add-brand-logo": {
      const logo = timeline.project.brandKit?.logo;
      if (!logo) throw new Error("BRAND_LOGO_UNAVAILABLE: set a registered logo before placement");
      if (Object.keys(operation).some(key => !["type", "id", "track", "attachedTo", "startTime", "durationTime", "transform"].includes(key))) {
        throw new Error("BRAND_LOGO_INVALID: unsupported placement field");
      }
      const { id, track, attachedTo, startTime, durationTime, transform } = operation;
      return applyOperation(timeline, { type: "insert-occurrence", occurrence: {
        id, name: id, track, attachedTo, startTime, durationTime, role: "video",
        mediaId: logo.mediaId, transform: transform ?? logo.transform,
      } });
    }
    case "insert-occurrence": {
      if (timeline.sequence.occurrences.some(({ id }) => id === operation.occurrence.id)) {
        throw new Error(`TIMELINE_IR_OPERATION_INVALID: occurrence already exists: ${operation.occurrence.id}`);
      }
      const inserted = structuredClone(operation.occurrence);
      if (operation.placement === "append") inserted.startTime = normalizeRationalTime(timeline.sequence.durationTime);
      timeline.sequence.occurrences.push(inserted);
      timeline.sequence.durationTime = maxRational(
        timeline.sequence.durationTime,
        addRationalTimes(inserted.startTime, inserted.durationTime, "TIMELINE_IR_OPERATION_INVALID"),
      );
      canonicalizeOccurrences(timeline);
      return;
    }
    case "rename-occurrence":
      requireText(operation.name, "operation.name");
      occurrence!.name = operation.name;
      return;
    case "trim-occurrence":
      occurrence!.durationTime = normalizeRationalTime(operation.durationTime);
      validateRational(occurrence!.durationTime, "operation.durationTime", true);
      if (operation.sourceStartTime) {
        occurrence!.sourceStartTime = normalizeRationalTime(operation.sourceStartTime);
        validateRational(occurrence!.sourceStartTime, "operation.sourceStartTime", false);
      }
      recomputeSequenceDuration(timeline);
      return;
    case "move-occurrence":
      occurrence!.startTime = normalizeRationalTime(operation.startTime);
      validateRational(occurrence!.startTime, "operation.startTime", false);
      if (operation.track !== undefined) {
        if (!Number.isInteger(operation.track) || operation.track < 0) throw new Error("TIMELINE_IR_OPERATION_INVALID: track must be a non-negative integer");
        occurrence!.track = operation.track;
      }
      recomputeSequenceDuration(timeline);
      canonicalizeOccurrences(timeline);
      return;
    case "split-occurrence": {
      if (occurrence!.ducking || timeline.sequence.occurrences.some(item => item.ducking?.narrationId === occurrenceId)) {
        throw new Error("TIMELINE_IR_OPERATION_INVALID: splitting linked ducking envelopes is unsupported");
      }
      if (occurrence!.fadeIn !== undefined || occurrence!.fadeOut !== undefined) {
        throw new Error("TIMELINE_IR_OPERATION_INVALID: splitting an occurrence with fades is unsupported");
      }
      if (occurrence!.attachedTo || timeline.sequence.occurrences.some((item) => item.attachedTo === occurrenceId)) {
        throw new Error("TIMELINE_IR_OPERATION_INVALID: splitting attached occurrences is unsupported");
      }
      if (timeline.sequence.storyElements.some((element) => element.occurrenceId === occurrenceId || element.attachedTo === occurrenceId)) {
        throw new Error("TIMELINE_IR_OPERATION_INVALID: splitting an occurrence referenced by a story element is unsupported");
      }
      requireText(operation.newOccurrenceId, "operation.newOccurrenceId");
      if (timeline.sequence.occurrences.some(({ id }) => id === operation.newOccurrenceId)) {
        throw new Error(`TIMELINE_IR_OPERATION_INVALID: occurrence already exists: ${operation.newOccurrenceId}`);
      }
      const splitOffsetTime = normalizeRationalTime(operation.splitOffsetTime);
      validateRational(splitOffsetTime, "operation.splitOffsetTime", true);
      if (compareRational(splitOffsetTime, occurrence!.durationTime) >= 0) {
        throw new Error("TIMELINE_IR_OPERATION_INVALID: splitOffsetTime must be inside the occurrence duration");
      }
      if (timeline.sequence.frameGridOrigin) {
        const cut = addRationalTimes(occurrence!.startTime, splitOffsetTime, "TIMELINE_IR_OPERATION_INVALID");
        const delta = parseRational(subtractRationalTimes(cut, timeline.sequence.frameGridOrigin, "TIMELINE_IR_OPERATION_INVALID"), "TIMELINE_IR_OPERATION_INVALID");
        const frame = parseRational(timeline.sequence.frameDuration, "TIMELINE_IR_OPERATION_INVALID");
        if ((delta.value * frame.timescale) % (delta.timescale * frame.value) !== 0n) {
          throw new Error("TIMELINE_IR_OPERATION_INVALID: split point is not frame aligned");
        }
      }
      const right = structuredClone(occurrence!);
      right.id = operation.newOccurrenceId;
      right.startTime = addRationalTimes(occurrence!.startTime, splitOffsetTime, "TIMELINE_IR_OPERATION_INVALID");
      right.durationTime = subtractRationalTimes(occurrence!.durationTime, splitOffsetTime, "TIMELINE_IR_OPERATION_INVALID");
      const sourceStartTime = occurrence!.sourceStartTime ?? { value: "0", timescale: "1" };
      right.sourceStartTime = addRationalTimes(sourceStartTime, splitOffsetTime, "TIMELINE_IR_OPERATION_INVALID");
      if (right.binding?.kind === "occurrence") delete right.binding;
      occurrence!.durationTime = splitOffsetTime;
      timeline.sequence.occurrences.push(right);
      canonicalizeOccurrences(timeline);
      return;
    }
    case "set-gain":
      if (!Number.isFinite(operation.gainDb)) throw new Error("TIMELINE_IR_OPERATION_INVALID: gainDb must be finite");
      occurrence!.gainDb = operation.gainDb;
      return;
    case "set-transform":
      validateTransform(operation.transform, "operation.transform");
      occurrence!.transform = structuredClone(operation.transform);
      return;
    case "remove-occurrence":
      timeline.sequence.occurrences = timeline.sequence.occurrences.filter(({ id }) => id !== operation.occurrenceId);
      timeline.sequence.storyElements = timeline.sequence.storyElements.filter(({ occurrenceId }) => occurrenceId !== operation.occurrenceId);
      recomputeSequenceDuration(timeline);
      return;
    case "add-marker":
      validateMarker(operation.marker);
      if (timeline.sequence.markers.some(({ id }) => id === operation.marker.id)) throw new Error(`TIMELINE_IR_OPERATION_INVALID: marker already exists: ${operation.marker.id}`);
      timeline.sequence.markers.push({ ...structuredClone(operation.marker), startTime: normalizeRationalTime(operation.marker.startTime), durationTime: normalizeRationalTime(operation.marker.durationTime) });
      return;
    case "add-title": {
      const titles = timeline.sequence.titles ??= [];
      if (titles.some(({ id }) => id === operation.title.id)) throw new Error(`TIMELINE_IR_OPERATION_INVALID: title already exists: ${operation.title.id}`);
      validateTitle(operation.title);
      const title = structuredClone(operation.title);
      const kit = timeline.project.brandKit;
      // A timing correction can remove and reinsert an existing title within one edit.
      if (kit && !before?.sequence.titles?.some(existing => existing.id === title.id)) {
        title.font ??= structuredClone(kit.font);
        title.style = { ...kit.titleStyle, ...title.style };
        validateBrandStyle(title.style);
        validateTitle(title);
      }
      titles.push(title);
      recomputeSequenceDuration(timeline);
      return;
    }
    case "remove-title": {
      const titles = timeline.sequence.titles ?? [];
      if (!titles.some(({ id }) => id === operation.titleId)) throw new Error(`TIMELINE_IR_OPERATION_INVALID: title not found: ${operation.titleId}`);
      timeline.sequence.titles = titles.filter(({ id }) => id !== operation.titleId);
      recomputeSequenceDuration(timeline);
      return;
    }
    case "add-transition": {
      const transitions = timeline.sequence.transitions ??= [];
      if (transitions.some(({ id }) => id === operation.transition.id)) throw new Error(`TIMELINE_IR_OPERATION_INVALID: transition already exists: ${operation.transition.id}`);
      validateTransition(timeline, operation.transition);
      transitions.push(structuredClone(operation.transition));
      return;
    }
    case "remove-transition": {
      const transitions = timeline.sequence.transitions ?? [];
      if (!transitions.some(({ id }) => id === operation.transitionId)) throw new Error(`TIMELINE_IR_OPERATION_INVALID: transition not found: ${operation.transitionId}`);
      timeline.sequence.transitions = transitions.filter(({ id }) => id !== operation.transitionId);
      return;
    }
    default:
      throw new Error(`TIMELINE_IR_UNSUPPORTED: unsupported Timeline IR operation: ${(operation as { type?: unknown }).type ?? "unknown"}`);
  }
}

function canonicalizeOccurrences(timeline: TimelineIr): void {
  timeline.sequence.occurrences.sort((left, right) => {
    const start = compareRational(left.startTime, right.startTime);
    if (start !== 0) return start;
    if (left.track !== right.track) return left.track - right.track;
    return left.id.localeCompare(right.id);
  });
}

function recomputeSequenceDuration(timeline: TimelineIr): void {
  let durationTime: RationalTime = { value: "0", timescale: "1" };
  for (const item of [...timeline.sequence.occurrences, ...timeline.sequence.storyElements]) {
    durationTime = maxRational(durationTime, addRationalTimes(item.startTime, item.durationTime, "TIMELINE_IR_OPERATION_INVALID"));
  }
  for (const title of timeline.sequence.titles ?? []) {
    durationTime = maxRational(durationTime, addRationalTimes(title.startTime, title.durationTime, "TIMELINE_IR_OPERATION_INVALID"));
  }
  timeline.sequence.durationTime = durationTime;
}

function validateMarker(marker: TimelineIrMarker): void {
  requireText(marker.id, "marker.id");
  requireText(marker.name, `marker ${marker.id}.name`);
  validateRational(marker.startTime, `marker ${marker.id}.startTime`, false);
  validateRational(marker.durationTime, `marker ${marker.id}.durationTime`, false);
}

function validateBrandStyle(style: TimelineIrTitleStyle): void {
  if (!style || typeof style !== "object" || Array.isArray(style)
      || Object.keys(style).some(key => !["fontSize", "color", "backgroundColor", "alignment"].includes(key))
      || typeof style.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(style.color)
      || style.backgroundColor !== undefined && (typeof style.backgroundColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(style.backgroundColor))
      || !Number.isFinite(style.fontSize) || style.fontSize! <= 0 || style.fontSize! > 1024
      || style.alignment !== undefined && !["left", "center", "right"].includes(style.alignment)) {
    throw new Error("BRAND_STYLE_UNSUPPORTED: use #RRGGBB, a positive fontSize up to 1024 and optional alignment");
  }
}

function validateBrandKit(timeline: TimelineIr, kit: BrandKit): void {
  if (!kit || typeof kit !== "object" || Array.isArray(kit)
      || Object.keys(kit).some(key => !["titleStyle", "font", "logo"].includes(key)) || !kit.font) {
    throw new Error("BRAND_KIT_INVALID: expected titleStyle, resolved font and optional logo");
  }
  validateBrandStyle(kit.titleStyle);
  validateFont(kit.font, "BRAND_FONT_INVALID");
  if (kit.logo !== undefined) {
    const logo = kit.logo;
    const resource = timeline.resources.find(item => item.id === logo?.mediaId);
    if (!logo || Object.keys(logo).some(key => !["mediaId", "sourceDigest", "transform"].includes(key))
        || resource?.mediaKind !== "image" || !resource.sourceDigest || resource.sourceDigest !== logo.sourceDigest
        || logo.transform?.rotationDegrees !== undefined) {
      throw new Error("BRAND_LOGO_UNAVAILABLE: expected a digest-bound registered still and supported transform");
    }
    validateTransform(logo.transform, "BRAND_LOGO_INVALID");
  }
}

function validateFont(font: TimelineIrTitleFont, field: string): void {
  if (!font || typeof font !== "object" || Array.isArray(font)
      || Object.keys(font).some((key) => !["family", "style", "postscriptName", "digest"].includes(key))
      || ![font.family, font.style, font.postscriptName].every((value) => typeof value === "string" && value.trim())
      || typeof font.digest !== "string" || !/^[a-f0-9]{64}$/.test(font.digest)) {
    throw new Error(`${field} requires an identifiable face and SHA-256`);
  }
}

function validateTitle(title: TimelineIrTitle): void {
  requireText(title.id, "title.id");
  requireText(title.text, `title ${title.id}.text`);
  validateRational(title.startTime, `title ${title.id}.startTime`, false);
  validateRational(title.durationTime, `title ${title.id}.durationTime`, true);
  if (!Number.isInteger(title.lane) || title.lane < 1) throw new Error(`TIMELINE_IR_INVALID: title ${title.id}.lane must be a positive integer`);
  if (title.font !== undefined) validateFont(title.font, `TIMELINE_IR_INVALID: title ${title.id}.font`);
  if (title.position && (![title.position.x, title.position.y].every(Number.isFinite)
    || ![title.position.x, title.position.y].every((value) => value >= -1 && value <= 1))) {
    throw new Error(`TIMELINE_IR_INVALID: title ${title.id}.position must use normalized coordinates in [-1, 1]`);
  }
  if (title.style) {
    if (title.style.fontFamily !== undefined) requireText(title.style.fontFamily, `title ${title.id}.style.fontFamily`);
    if (title.style.fontSize !== undefined && (!Number.isFinite(title.style.fontSize) || title.style.fontSize <= 0)) {
      throw new Error(`TIMELINE_IR_INVALID: title ${title.id}.style.fontSize must be positive`);
    }
    if (title.style.backgroundColor !== undefined && (typeof title.style.backgroundColor !== "string"
        || !/^#[0-9a-fA-F]{6}$/.test(title.style.backgroundColor))) {
      throw new Error("TIMELINE_IR_INVALID: title background requires #RRGGBB");
    }
    if (title.style.color !== undefined) requireText(title.style.color, `title ${title.id}.style.color`);
    if (title.style.alignment !== undefined && !["left", "center", "right"].includes(title.style.alignment)) {
      throw new Error(`TIMELINE_IR_INVALID: title ${title.id}.style.alignment is unsupported`);
    }
  }
}

function validateTransition(timeline: TimelineIr, transition: TimelineIrTransition): void {
  requireText(transition.id, "transition.id");
  if (transition.kind !== "cross-dissolve") throw new Error(`TIMELINE_IR_INVALID: transition ${transition.id}.kind is unsupported`);
  requireText(transition.beforeOccurrenceId, `transition ${transition.id}.beforeOccurrenceId`);
  requireText(transition.afterOccurrenceId, `transition ${transition.id}.afterOccurrenceId`);
  validateRational(transition.durationTime, `transition ${transition.id}.durationTime`, true);
  const occurrences = timeline.sequence.occurrences;
  const before = occurrences.find(({ id }) => id === transition.beforeOccurrenceId);
  const after = occurrences.find(({ id }) => id === transition.afterOccurrenceId);
  if (!before || !after) throw new Error(`TIMELINE_IR_INVALID: transition ${transition.id} participants must exist`);
  const sameTrack = occurrences.filter(({ track }) => track === before.track);
  const beforeIndex = sameTrack.findIndex(({ id }) => id === before.id);
  const afterIndex = sameTrack.findIndex(({ id }) => id === after.id);
  if (before.track !== after.track || beforeIndex < 0 || afterIndex !== beforeIndex + 1) {
    throw new Error(`TIMELINE_IR_INVALID: transition ${transition.id} participants must be adjacent on one track`);
  }
  if (compareRational(addRationalTimes(before.startTime, before.durationTime), after.startTime) !== 0) {
    throw new Error(`TIMELINE_IR_INVALID: transition ${transition.id} participants must meet at one boundary`);
  }
  if (compareRational(transition.durationTime, before.durationTime) > 0 || compareRational(transition.durationTime, after.durationTime) > 0) {
    throw new Error(`TIMELINE_IR_INVALID: transition ${transition.id}.durationTime exceeds a participant duration`);
  }
}

function validateTransform(transform: TimelineIrTransform, field: string): void {
  if (!transform || typeof transform !== "object") throw new Error(`TIMELINE_IR_INVALID: ${field} must be an object`);
  const allowedKeys = new Set(["scaleX", "scaleY", "positionX", "positionY", "rotationDegrees"]);
  for (const key of Object.keys(transform)) {
    if (!allowedKeys.has(key)) throw new Error(`TIMELINE_IR_INVALID: ${field}.${key} is not supported`);
  }
  if (!Number.isFinite(transform.scaleX) || transform.scaleX <= 0) throw new Error(`TIMELINE_IR_INVALID: ${field}.scaleX must be positive`);
  if (!Number.isFinite(transform.scaleY) || transform.scaleY <= 0) throw new Error(`TIMELINE_IR_INVALID: ${field}.scaleY must be positive`);
  for (const [name, value] of [
    ["positionX", transform.positionX],
    ["positionY", transform.positionY],
    ["rotationDegrees", transform.rotationDegrees],
  ] as const) {
    if (value !== undefined && !Number.isFinite(value)) throw new Error(`TIMELINE_IR_INVALID: ${field}.${name} must be finite`);
  }
}

function storyElementToIr(element: StoryElement, binding?: (kind: TimelineIrBindingKind, identity: string) => TimelineIrBinding): TimelineIrStoryElement {
  return {
    id: element.id,
    kind: element.kind,
    startTime: requiredRational(element.startTime, `story element ${element.id} startTime`),
    durationTime: requiredRational(element.durationTime, `story element ${element.id} durationTime`),
    ...(element.lane !== undefined ? { lane: element.lane } : {}),
    ...(element.text !== undefined ? { text: element.text } : {}),
    ...(element.attachedTo ? { attachedTo: element.attachedTo } : {}),
    ...(binding ? { binding: binding("story-element", element.id) } : {}),
  };
}

function requiredRational(value: RationalTime | undefined, field: string): RationalTime {
  if (!value) throw new Error(`TIMELINE_IR_INVALID: ${field} is required`);
  validateRational(value, field, false);
  return normalizeRationalTime(value);
}

function validateRational(value: RationalTime, field: string, requirePositive: boolean): void {
  const parsed = parseRational(value, "TIMELINE_IR_INVALID");
  if (parsed.value < 0n) throw new Error(`TIMELINE_IR_INVALID: ${field} cannot be negative`);
  if (requirePositive && parsed.value <= 0n) throw new Error(`TIMELINE_IR_INVALID: ${field} must be positive`);
}

function compareRational(left: RationalTime, right: RationalTime): number {
  const leftParts = parseRational(left, "TIMELINE_IR_INVALID");
  const rightParts = parseRational(right, "TIMELINE_IR_INVALID");
  const difference = leftParts.value * rightParts.timescale - rightParts.value * leftParts.timescale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function validateRevision(revision: ContextRevision): void {
  requireText(revision?.id, "revision.id");
  if (!Number.isSafeInteger(revision.sequence) || revision.sequence < 0) throw new Error("TIMELINE_IR_INVALID: revision.sequence must be a non-negative safe integer");
  requireText(revision.timestamp, "revision.timestamp");
}

function validateBinding(binding: TimelineIrBinding | undefined, field: string): void {
  if (!binding) return;
  requireText(binding.provider, `${field}.provider`);
  requireText(binding.kind, `${field}.kind`);
  if (![
    "project",
    "sequence",
    "resource",
    "occurrence",
    "story-element",
  ].includes(binding.kind)) throw new Error(`TIMELINE_IR_INVALID: ${field}.kind is unsupported`);
  requireText(binding.identity, `${field}.identity`);
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`TIMELINE_IR_INVALID: ${field} must be non-empty`);
}

function requirePositiveInteger(value: unknown, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`TIMELINE_IR_INVALID: ${field} must be a positive integer`);
  }
}

function requireObjectEntries(values: readonly unknown[], label: string): void {
  for (const value of values) {
    if (!asRecord(value)) throw new Error(`TIMELINE_IR_INVALID: ${label} entries must be objects`);
  }
}

function uniqueIds(values: string[], label: string): Set<string> {
  const ids = new Set<string>();
  for (const value of values) {
    requireText(value, `${label}.id`);
    if (ids.has(value)) throw new Error(`TIMELINE_IR_INVALID: duplicate ${label} id ${value}`);
    ids.add(value);
  }
  return ids;
}

function normalizeRationalTime(value: RationalTime): RationalTime {
  const parsed = parseRational(value, "TIMELINE_IR_INVALID");
  const absolute = parsed.value < 0n ? -parsed.value : parsed.value;
  const divisor = greatestCommonDivisor(absolute, parsed.timescale);
  return { value: String(parsed.value / divisor), timescale: String(parsed.timescale / divisor) };
}

function maxRational(left: RationalTime, right: RationalTime): RationalTime {
  const leftParts = parseRational(left, "TIMELINE_IR_INVALID");
  const rightParts = parseRational(right, "TIMELINE_IR_INVALID");
  return leftParts.value * rightParts.timescale >= rightParts.value * leftParts.timescale ? left : right;
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left || 1n;
}

function nextRevision(timeline: TimelineIr, previous: ContextRevision, timestamp: string): ContextRevision {
  return { id: `ir:${timelineIrDigest(timeline)}`, sequence: previous.sequence + 1, timestamp };
}

function assertRevision(actual: ContextRevision, expected: ContextRevision): void {
  if (actual.id !== expected.id || actual.sequence !== expected.sequence) throw new Error("STALE_CONTEXT: desired timeline revision changed before editing");
}

function sameRevision(left: ContextRevision, right: ContextRevision): boolean {
  return left.id === right.id && left.sequence === right.sequence;
}

function changedIds(before: TimelineIr, after: TimelineIr): Pick<TimelineIrPreview, "brandKitChanged" | "changedOccurrenceIds" | "changedMarkerIds" | "changedTitleIds" | "changedTransitionIds"> {
  const occurrenceIds = new Set([...before.sequence.occurrences, ...after.sequence.occurrences].map(({ id }) => id));
  const markerIds = new Set([...before.sequence.markers, ...after.sequence.markers].map(({ id }) => id));
  const titleIds = new Set([
    ...(before.sequence.titles ?? []).map(({ id }) => id),
    ...(after.sequence.titles ?? []).map(({ id }) => id),
  ]);
  const transitionIds = new Set([
    ...(before.sequence.transitions ?? []).map(({ id }) => id),
    ...(after.sequence.transitions ?? []).map(({ id }) => id),
  ]);
  return {
    ...(stableJson(before.project.brandKit) !== stableJson(after.project.brandKit) ? { brandKitChanged: true as const } : {}),
    changedOccurrenceIds: [...occurrenceIds].filter((id) => JSON.stringify(before.sequence.occurrences.find((item) => item.id === id)) !== JSON.stringify(after.sequence.occurrences.find((item) => item.id === id))),
    changedMarkerIds: [...markerIds].filter((id) => JSON.stringify(before.sequence.markers.find((item) => item.id === id)) !== JSON.stringify(after.sequence.markers.find((item) => item.id === id))),
    changedTitleIds: [...titleIds].filter((id) => JSON.stringify(before.sequence.titles?.find((item) => item.id === id)) !== JSON.stringify(after.sequence.titles?.find((item) => item.id === id))),
    changedTransitionIds: [...transitionIds].filter((id) => JSON.stringify(before.sequence.transitions?.find((item) => item.id === id)) !== JSON.stringify(after.sequence.transitions?.find((item) => item.id === id))),
  };
}

function changedTimelineElements(changed: Pick<TimelineIrPreview, "brandKitChanged" | "changedOccurrenceIds" | "changedMarkerIds" | "changedTitleIds" | "changedTransitionIds">): boolean {
  return changed.brandKitChanged === true
    || changed.changedOccurrenceIds.length > 0
    || changed.changedMarkerIds.length > 0
    || changed.changedTitleIds.length > 0
    || changed.changedTransitionIds.length > 0;
}

function editState(state: EditingSessionState): EditingSessionState {
  return state === "possibly_stale" || state === "conflicted" || state === "rebased" || state === "waiting_for_materialization" ? state : "dirty";
}

function sourceName(source: string, fallback: string): string {
  return source.split(/[\\/]/).pop() || fallback;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value).filter(([, child]) => child !== undefined).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
