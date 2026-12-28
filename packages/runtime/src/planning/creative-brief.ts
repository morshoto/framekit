import { createHash } from "node:crypto";
import type { MediaSourceIdentity } from "../domain/media.js";

export type BriefChoice = { kind: "specified"; value: string } | { kind: "no-preference" };

/** User choices and proposed inferences remain distinct until explicitly reviewed. */
export interface CreativeBrief {
  schemaVersion: 1;
  id: string;
  version: number;
  purpose: BriefChoice;
  audience: BriefChoice;
  direction?: BriefDirection;
  durationSeconds: { min: number; max: number };
  aspectRatio: string;
  theme: string;
  visualDirection: string;
  requiredContent: string[];
  excludedContent: string[];
  speechPolicy: BriefChoice;
  musicPolicy: BriefChoice;
  captionPolicy: BriefChoice;
  sourceCoverage: { requirement: string; sourceId: string; sourceDigest?: string; start: number; end: number }[];
  inferences: { field: string; value: string; reason: string; accepted: boolean }[];
  reviewPrompts: string[];
}

export interface AcceptedCreativeBrief {
  id: string;
  version: number;
  digest: string;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(brief: CreativeBrief): string {
  return createHash("sha256").update(canonical(brief)).digest("hex");
}

/** Content identity for a reviewed or incomplete draft; this is not acceptance. */
export function creativeBriefDigest(brief: CreativeBrief): string {
  reviewCreativeBrief(brief);
  const json = JSON.stringify(brief);
  if (json === undefined || canonical(brief) !== canonical(JSON.parse(json))) throw new Error("INVALID_BRIEF: draft must be JSON-safe");
  return digest(brief);
}

export interface BriefDirection {
  schemaVersion: 1;
  intentId: string;
  deliveryFormat?: string;
  emotionalArc?: string[];
  scenes: {
    sceneId: string;
    purpose: string;
    pacing?: string;
    position?: "first" | "last";
    minSeconds?: number;
    requires?: string[];
  }[];
}

export type BriefConflict =
  | { kind: "order"; sceneIds: string[]; position: "first" | "last" }
  | { kind: "duration"; sceneIds: string[]; shortfallSeconds: number }
  | { kind: "excluded" | "uncovered"; sceneIds: string[]; requirement: string };

function validId(value: unknown): value is string {
  return nonempty(value) && /^[\p{L}\p{N}_-]+$/u.test(value);
}

function validateDirection({ direction, inferences }: CreativeBrief): void {
  const targets = new Map<string, unknown>();
  if (direction !== undefined) {
    if (!direction || direction.schemaVersion !== 1 || !validId(direction.intentId)
      || !Array.isArray(direction.scenes) || !direction.scenes.length
      || (direction.deliveryFormat !== undefined && !nonempty(direction.deliveryFormat))
      || (direction.emotionalArc !== undefined && (!Array.isArray(direction.emotionalArc)
        || !direction.emotionalArc.length || !direction.emotionalArc.every(nonempty)))) {
      throw new Error("INVALID_BRIEF: invalid direction");
    }
    targets.set("direction.deliveryFormat", direction.deliveryFormat);
    targets.set("direction.emotionalArc", direction.emotionalArc);
    const ids = new Set<string>();
    for (const scene of direction.scenes) {
      if (!scene || !validId(scene.sceneId) || ids.has(scene.sceneId) || !nonempty(scene.purpose)
        || (scene.position !== undefined && scene.position !== "first" && scene.position !== "last")
        || (scene.requires !== undefined && (!Array.isArray(scene.requires) || !scene.requires.every(nonempty)))
        || (scene.pacing !== undefined && !nonempty(scene.pacing))
        || (scene.minSeconds !== undefined && (!Number.isFinite(scene.minSeconds) || scene.minSeconds <= 0))) {
        throw new Error("INVALID_BRIEF: invalid or duplicate direction scene");
      }
      ids.add(scene.sceneId);
      targets.set(`direction.scenes.${scene.sceneId}.pacing`, scene.pacing);
    }
  }
  for (const { field } of inferences) {
    if (field !== "direction" && !field.startsWith("direction.")) continue;
    if (!targets.has(field) || targets.get(field) !== undefined) {
      throw new Error("INVALID_BRIEF: unknown, duplicate or explicit direction inference target");
    }
    targets.delete(field);
  }
}

function reviewConstraints(brief: CreativeBrief) {
  validateDirection(brief);
  const scenes = brief.direction?.scenes ?? [];
  const conflicts: BriefConflict[] = [];
  for (const position of ["first", "last"] as const) {
    const sceneIds = scenes.filter(scene => scene.position === position).map(scene => scene.sceneId);
    if (sceneIds.length > 1) conflicts.push({ kind: "order", sceneIds, position });
  }
  const timed = scenes.filter(scene => scene.minSeconds !== undefined);
  const total = timed.reduce((sum, scene) => sum + scene.minSeconds!, 0);
  if (!Number.isFinite(total)) throw new Error("INVALID_BRIEF: duration overflow");
  if (total - brief.durationSeconds.max > Number.EPSILON * total * timed.length) {
    conflicts.push({ kind: "duration", sceneIds: timed.map(scene => scene.sceneId), shortfallSeconds: total - brief.durationSeconds.max });
  }
  const required = new Set([...brief.requiredContent, ...scenes.flatMap(scene => scene.requires ?? [])]);
  const missing = new Set<string>();
  for (const requirement of required) {
    const sceneIds = scenes.filter(scene => scene.requires?.includes(requirement)).map(scene => scene.sceneId);
    if (brief.excludedContent.includes(requirement)) conflicts.push({ kind: "excluded", sceneIds, requirement });
    if (!brief.sourceCoverage.some(item => item.requirement === requirement && item.sourceDigest)) {
      missing.add(requirement);
      if (sceneIds.length) conflicts.push({ kind: "uncovered", sceneIds, requirement });
    }
  }
  for (const item of brief.sourceCoverage) if (!item.sourceDigest) missing.add(item.requirement);
  return { missingCoverage: [...missing], ...(conflicts.length ? { conflicts } : {}) };
}

/** Compare reusable scene decisions only. A new version always needs fresh approval. */
export function directionImpact(previous: CreativeBrief, current: CreativeBrief) {
  function dependencies(brief: CreativeBrief) {
    reviewCreativeBrief(brief);
    const { direction, version, reviewPrompts, inferences, ...global } = brief;
    const { scenes = [], ...intent } = direction ?? {};
    const local = new Map(scenes.map(scene => [scene.sceneId, canonical({
      scene, inferences: inferences.filter(item => item.field.startsWith(`direction.scenes.${scene.sceneId}.`)),
    })]));
    const transitions = scenes.slice(1).map((scene, i) => [scenes[i]!.sceneId, scene.sceneId] as const);
    return { local, transitions, shared: canonical({ global, intent, inferences: inferences.filter(item => !item.field.startsWith("direction.scenes.")) }) };
  }
  const before = dependencies(previous);
  const after = dependencies(current);
  const ids = new Set([...before.local.keys(), ...after.local.keys()]);
  const sceneIds = [...ids].filter(id => before.shared !== after.shared || before.local.get(id) !== after.local.get(id));
  const edges = new Map([...before.transitions, ...after.transitions].map(pair => [canonical(pair), pair]));
  const transitions = [...edges.values()].filter(pair => pair.some(id => sceneIds.includes(id))
    || ![before, after].every(side => side.transitions.some(([a, b]) => a === pair[0] && b === pair[1])));
  return { sceneIds, transitions, recheckDuration: sceneIds.length > 0 || transitions.length > 0 };
}

export interface CreativeBriefReview {
  conflicts?: BriefConflict[];
  missingCoverage: string[];
  pendingInferences: string[];
}

/** Review is read-only and makes outstanding decisions visible before acceptance. */
export function reviewCreativeBrief(brief: CreativeBrief): CreativeBriefReview {
  if (!brief || brief.schemaVersion !== 1 || !nonempty(brief.id) || !Number.isSafeInteger(brief.version) || brief.version < 1) throw new Error("INVALID_BRIEF: identity and version are required");
  for (const choice of [brief.purpose, brief.audience, brief.speechPolicy, brief.musicPolicy, brief.captionPolicy]) {
    if (!choice || (choice.kind !== "no-preference" && (choice.kind !== "specified" || !nonempty(choice.value)))) throw new Error("INVALID_BRIEF: purpose, audience and policies require explicit choices");
  }
  const duration = brief.durationSeconds;
  if (!duration || !Number.isFinite(duration.min) || !Number.isFinite(duration.max) || duration.min <= 0 || duration.max < duration.min) throw new Error("INVALID_BRIEF: invalid duration");
  if (![brief.aspectRatio, brief.theme, brief.visualDirection].every(nonempty)) throw new Error("INVALID_BRIEF: format and policies are required");
  if (!Array.isArray(brief.requiredContent) || !Array.isArray(brief.excludedContent) || !Array.isArray(brief.reviewPrompts) || !Array.isArray(brief.sourceCoverage) || !Array.isArray(brief.inferences)) throw new Error("INVALID_BRIEF: content and review lists are required");
  if (![...brief.requiredContent, ...brief.excludedContent, ...brief.reviewPrompts].every(nonempty)) throw new Error("INVALID_BRIEF: empty content or review prompt");
  for (const coverage of brief.sourceCoverage) {
    if (!coverage || !nonempty(coverage.requirement) || !nonempty(coverage.sourceId) || (coverage.sourceDigest !== undefined && !/^(?:sha256:)?[a-f0-9]{64}$/.test(coverage.sourceDigest)) || !Number.isFinite(coverage.start) || !Number.isFinite(coverage.end) || coverage.start < 0 || coverage.end <= coverage.start) throw new Error("INVALID_BRIEF: invalid source coverage");
  }
  const explicitChoices: Record<string, BriefChoice> = {
    purpose: brief.purpose, audience: brief.audience, speechPolicy: brief.speechPolicy,
    musicPolicy: brief.musicPolicy, captionPolicy: brief.captionPolicy,
  };
  for (const item of brief.inferences) {
    if (!item || !nonempty(item.field) || !nonempty(item.value) || !nonempty(item.reason) || typeof item.accepted !== "boolean") throw new Error("INVALID_BRIEF: invalid inference");
    if (explicitChoices[item.field]?.kind === "specified" || ["aspectRatio", "theme", "visualDirection"].includes(item.field)) throw new Error("INVALID_BRIEF: inference conflicts with explicit user choice");
  }
  return {
    ...reviewConstraints(brief),
    pendingInferences: brief.inferences.filter((item) => !item.accepted).map((item) => item.field),
  };
}

/** Acceptance is an explicit caller action, not an inference from a complete draft. */
export function acceptCreativeBrief(brief: CreativeBrief): AcceptedCreativeBrief {
  const review = reviewCreativeBrief(brief);
  if (review.conflicts?.length) throw new Error("INVALID_BRIEF: review order, duration or coverage conflicts: " + review.conflicts.map(item => item.kind).join(", "));
  if (review.missingCoverage.length) throw new Error("INVALID_BRIEF: missing source coverage");
  if (review.pendingInferences.length) throw new Error("INVALID_BRIEF: inference requires review");
  return { id: brief.id, version: brief.version, digest: creativeBriefDigest(brief) };
}

/** Make a detached new version; existing acceptance remains bound to the old version. */
export function reviseCreativeBrief(previous: CreativeBrief, proposed: CreativeBrief): CreativeBrief {
  reviewCreativeBrief(previous);
  if (proposed.id !== previous.id || proposed.version !== previous.version) throw new Error("INVALID_BRIEF: revision must preserve identity and base version");
  if (previous.version === Number.MAX_SAFE_INTEGER) throw new Error("INVALID_BRIEF: version overflow");
  const revised = structuredClone({ ...proposed, version: previous.version + 1 });
  reviewCreativeBrief(revised);
  return revised;
}

/** Downstream plans must call this before use to reject changed requirements. */
export function assertBriefBinding(accepted: AcceptedCreativeBrief, current: CreativeBrief): void {
  if (accepted.id !== current.id || accepted.version !== current.version || accepted.digest !== digest(current)) throw new Error("STALE_BRIEF: accepted brief has changed");
  acceptCreativeBrief(current);
}


/** Check accepted source IDs, byte digests and ranges against a current registry. This does not verify content meaning or read source bytes. */
export function assertBriefSourceCoverage(accepted: AcceptedCreativeBrief, brief: CreativeBrief, media: readonly MediaSourceIdentity[]): void {
  assertBriefBinding(accepted, brief);
  if (!Array.isArray(media)) throw new Error("BRIEF_COVERAGE_UNAVAILABLE: current source registry is required");
  for (const coverage of brief.sourceCoverage) {
    const matches = media.filter((source) => source.mediaId === coverage.sourceId);
    const source = matches.length === 1 ? matches[0] : undefined;
    if (!source || !coverage.sourceDigest || !source.sourceDigest
      || source.sourceDigest.replace(/^sha256:/, "") !== coverage.sourceDigest.replace(/^sha256:/, "")
      || !Number.isFinite(source.duration) || source.duration! < coverage.end) {
      throw new Error("BRIEF_COVERAGE_UNAVAILABLE: source identity, digest or range no longer matches the registry");
    }
  }
}
