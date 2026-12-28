import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ContextRevision, RationalTime } from "../domain/primitives.js";
import type { TimelineIr, TimelineIrEditOperation } from "../timeline/editing-session.js";
import { addRationalTimes, parseRational } from "../timeline/rational-time.js";
import type { FramekitProjectDocument } from "./project-store.js";

export interface SceneAnnotation {
  sceneId: string;
  occurrenceId: string;
  role: string;
  origin: "explicit" | "inferred" | "unknown";
  rationale: string;
  protected: boolean;
  evidence: { ref: string; start: RationalTime; end: RationalTime }[];
}

interface SceneBinding extends SceneAnnotation {
  projectId: string;
  sequenceId: string;
  revision: ContextRevision;
  mediaId: string;
  sourceIdentity: string;
  occurrenceIdentity: string | null;
  sourceIn: RationalTime;
  sourceOut: RationalTime;
  start: RationalTime;
  end: RationalTime;
  track: number;
  staleReason?: string;
}

export interface SceneMap { version: 1; bindings: SceneBinding[] }
export interface SceneQuery { role?: string; occurrenceId?: string; at?: RationalTime }

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("SCENE_INVALID: " + message);
}

function text(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function compare(a: RationalTime, b: RationalTime) {
  const x = parseRational(a, "SCENE_INVALID");
  const y = parseRational(b, "SCENE_INVALID");
  const delta = x.value * y.timescale - y.value * x.timescale;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}

function placement(ir: TimelineIr, id: string) {
  const clip = ir.sequence.occurrences.find(item => item.id === id);
  const media = ir.resources.find(item => item.id === clip?.mediaId);
  if (!clip || !media) return;
  const sourceIn = clip.sourceStartTime ?? { value: "0", timescale: "1" };
  const sourceIdentity = createHash("sha256").update(JSON.stringify([
    media.id, media.source, media.sourceDigest, media.binding?.provider, media.binding?.identity,
    media.sourceRange?.start.value, media.sourceRange?.start.timescale, media.sourceRange?.duration.value, media.sourceRange?.duration.timescale,
  ])).digest("hex");
  return { projectId: ir.project.id, sequenceId: ir.sequence.id, revision: structuredClone(ir.revision),
    occurrenceIdentity: clip.binding ? JSON.stringify([clip.binding.provider, clip.binding.identity]) : null,
    mediaId: media.id, sourceIdentity, sourceIn, sourceOut: addRationalTimes(sourceIn, clip.durationTime),
    start: clip.startTime, end: addRationalTimes(clip.startTime, clip.durationTime), track: clip.track };
}

function supported(binding: SceneBinding) {
  return binding.evidence.every(span => compare(span.start, binding.sourceIn) >= 0 && compare(span.end, binding.sourceOut) <= 0);
}

export function validateScenes(map: SceneMap) {
  check(map?.version === 1 && Array.isArray(map.bindings), "unsupported scene mapping");
  const seen = new Set<string>();
  for (const b of map.bindings) {
    check([b.sceneId, b.occurrenceId, b.role, b.rationale, b.projectId, b.sequenceId, b.mediaId,
      b.revision.id, b.revision.timestamp].every(text) && /^[a-f0-9]{64}$/.test(b.sourceIdentity)
      && (b.occurrenceIdentity === null || text(b.occurrenceIdentity))
      && Number.isSafeInteger(b.revision.sequence) && b.revision.sequence >= 0
      && Number.isSafeInteger(b.track) && b.track >= 0 && typeof b.protected === "boolean"
      && ["explicit", "inferred", "unknown"].includes(b.origin)
      && (b.staleReason === undefined || text(b.staleReason)), "invalid scene provenance");
    const key = JSON.stringify([b.sceneId, b.occurrenceId]);
    check(!seen.has(key), "duplicate scene occurrence");
    seen.add(key);
    check(compare(b.start, b.end) < 0 && compare(b.sourceIn, b.sourceOut) < 0
      && Array.isArray(b.evidence) && b.evidence.every(span => text(span.ref) && compare(span.start, span.end) < 0)
      && supported(b), "invalid interval or uncovered evidence");
  }
}

export function bindScenes(ir: TimelineIr, annotations: SceneAnnotation[]): SceneMap {
  const bindings = annotations.map(({ sceneId, occurrenceId, role, origin, rationale, protected: protect, evidence }) => {
    const current = placement(ir, occurrenceId);
    check(current, "missing occurrence or media");
    return { sceneId, occurrenceId, role, origin, rationale, protected: protect, evidence: structuredClone(evidence), ...current };
  });
  const map = { version: 1 as const, bindings };
  validateScenes(map);
  return map;
}

function staleReason(ir: TimelineIr, b: SceneBinding) {
  if (b.staleReason) return b.staleReason;
  if (ir.sequence.occurrences.find(clip => clip.id === b.occurrenceId)?.enabled === false) return "occurrence disabled";
  const current = placement(ir, b.occurrenceId);
  if (!current) return "missing occurrence or media";
  for (const key of Object.keys(current) as (keyof typeof current)[]) {
    if (!isDeepStrictEqual(current[key], b[key])) return key + " changed";
  }
}

export function resolveScenes(project: FramekitProjectDocument, query: SceneQuery) {
  const bindings = project.scenes?.bindings ?? [];
  const candidates = bindings.filter(b =>
    (query.role === undefined || b.role === query.role)
    && (query.occurrenceId === undefined || b.occurrenceId === query.occurrenceId)
    && (!query.at || compare(b.start, query.at) <= 0 && compare(query.at, b.end) < 0))
    .sort((a, b) => compare(a.start, b.start) || a.track - b.track ||
      (a.occurrenceId < b.occurrenceId ? -1 : a.occurrenceId > b.occurrenceId ? 1 : 0));
  const matches: SceneBinding[] = [];
  const stale: { binding: SceneBinding; reason: string }[] = [];
  for (const b of candidates) {
    const reason = staleReason(project.timeline, b);
    if (reason) stale.push({ binding: b, reason });
    else matches.push(b);
  }
  const conflicts = bindings.filter(b => matches.some(hit => hit.occurrenceId === b.occurrenceId && hit.role !== b.role));
  const status = conflicts.length || candidates.length > 1 ? "clarify" : stale.length ? "stale"
    : !matches.length || matches[0]!.origin === "unknown" || !matches[0]!.evidence.length ? "missing" : "resolved";
  return { status, matches, conflicts, stale, revision: project.timeline.revision,
    ...(status === "clarify" ? { instruction: "Clarify the occurrence or correct conflicting annotations before editing." } : {}) };
}

// Only a verified edit can carry evidence forward. Never recover stale entries by media or proximity.
export function reconcileScenes(before: FramekitProjectDocument, after: TimelineIr, operations: TimelineIrEditOperation[]): SceneMap {
  const bindings = before.scenes!.bindings.map(b => {
    const prior = staleReason(before.timeline, b);
    if (prior) return { ...b, staleReason: prior };
    const ids = new Set([b.occurrenceId]);
    for (const op of operations) {
      if (op.type === "split-occurrence" && ids.has(op.occurrenceId)) ids.add(op.newOccurrenceId);
      if (op.type === "remove-occurrence") ids.delete(op.occurrenceId);
    }
    const children = [...ids].flatMap(occurrenceId => {
      const current = placement(after, occurrenceId);
      if (!current || current.sourceIdentity !== b.sourceIdentity) return [];
      if (occurrenceId === b.occurrenceId && current.occurrenceIdentity !== b.occurrenceIdentity) return [];
      const next = { ...b, occurrenceId, ...current };
      return supported(next) ? [next] : [];
    });
    if (children.length === 1) return children[0]!;
    return { ...b, staleReason: "source removed, replaced or evidence needs review" };
  });
  return { version: 1, bindings };
}

/** Extend in place. Never ripple later clips or silently overwrite another shot. */
export function planSceneExtension(project: FramekitProjectDocument, query: SceneQuery, extendBy: RationalTime) {
  check(parseRational(extendBy, "SCENE_INVALID").value > 0n, "extension must be positive");
  const selection = resolveScenes(project, query);
  if (selection.status !== "resolved") return { selection };
  const hit = selection.matches[0]!;
  const ir = project.timeline;
  const clip = ir.sequence.occurrences.find(item => item.id === hit.occurrenceId)!;
  const resource = ir.resources.find(item => item.id === hit.mediaId)!;
  check(resource.mediaKind !== "image" && (resource.metadata || resource.sourceRange), "source handles unavailable");
  const end = addRationalTimes(hit.end, extendBy);
  for (const b of project.scenes!.bindings) {
    if (!b.protected) continue;
    check(!staleReason(ir, b), "review stale protected section");
    check(b.occurrenceId !== hit.occurrenceId && (compare(b.start, end) >= 0 || compare(b.end, hit.end) <= 0),
      "extension affects protected section " + b.sceneId);
  }
  for (const other of ir.sequence.occurrences) {
    if (other.id === clip.id || other.track !== clip.track) continue;
    check(compare(other.startTime, end) >= 0 || compare(addRationalTimes(other.startTime, other.durationTime), hit.end) <= 0,
      "extension overlaps " + other.id);
  }
  const operation: TimelineIrEditOperation = { type: "trim-occurrence", occurrenceId: hit.occurrenceId,
    durationTime: addRationalTimes(clip.durationTime, extendBy) };
  return { selection, operation };
}
