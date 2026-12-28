import { createHash } from "node:crypto";
import type { RationalTime } from "../domain/primitives.js";
import { decimalSeconds, parseRational } from "../timeline/rational-time.js";
import { reviewCreativeBrief, type BriefDirection, type CreativeBrief } from "./creative-brief.js";

type Scene = BriefDirection["scenes"][number];
type Evidence = CreativeBrief["sourceCoverage"][number];
export interface SceneConflict {
  kind: "order" | "minimum" | "capacity" | "coverage" | "overlap" | "duplicate" | "ambiguous";
  sceneIds: string[];
  shortfallFrames?: number;
  suggestion: string;
}

export function frameCounter(frameDuration: RationalTime) {
  const frame = parseRational(frameDuration, "INVALID_FRAME_DURATION");
  if (frame.value <= 0n) throw new Error("INVALID_FRAME_DURATION: expected a positive frame duration");
  return (end: number, rounding: "up" | "down" | "nearest", start = 0) => {
    const a = decimalSeconds(start);
    const b = decimalSeconds(end);
    const n = (b.value * a.timescale - a.value * b.timescale) * frame.timescale;
    const d = a.timescale * b.timescale * frame.value;
    const result = Number((n + (rounding === "up" ? d - 1n : rounding === "nearest" ? d / 2n : 0n)) / d);
    if (!Number.isSafeInteger(result)) throw new Error("INVALID_FRAME_DURATION: unsafe frame count");
    return result;
  };
}

function sum(values: number[]) {
  const total = values.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(total)) throw new Error("INVALID_FRAME_DURATION: unsafe frame total");
  return total;
}

interface Allocation {
  sceneId: string;
  minimumFrames: number;
  capacityFrames: number;
  weight: number;
}

/** Pin saturated scenes before applying largest remainders to the final pool. */
export function distribute(scenes: Allocation[], extra: number) {
  const budgets = new Map(scenes.map(s => [s.sceneId, s.minimumFrames]));
  let pool = scenes;
  while (extra > 0) {
    const denominator = BigInt(sum(pool.map(s => s.weight)));
    const shares = pool.map(scene => {
      const numerator = BigInt(extra) * BigInt(scene.weight);
      return { scene, whole: Number(numerator / denominator), remainder: numerator % denominator };
    });
    const full = shares.filter(({ scene, whole }) => whole >= scene.capacityFrames - scene.minimumFrames);
    if (full.length) {
      for (const { scene } of full) {
        budgets.set(scene.sceneId, scene.capacityFrames);
        extra -= scene.capacityFrames - scene.minimumFrames;
      }
      pool = pool.filter(s => budgets.get(s.sceneId)! < s.capacityFrames);
      continue;
    }
    let residual = extra - sum(shares.map(s => s.whole));
    shares.sort((a, b) => a.remainder === b.remainder
      ? (a.scene.sceneId < b.scene.sceneId ? -1 : 1) : a.remainder > b.remainder ? -1 : 1);
    for (const { scene, whole } of shares) {
      budgets.set(scene.sceneId, scene.minimumFrames + whole + (residual-- > 0 ? 1 : 0));
    }
    break;
  }
  return budgets;
}

function overlaps(a: Evidence, b: Evidence) {
  return !!a.sourceDigest && a.sourceDigest.replace(/^sha256:/, "") === b.sourceDigest?.replace(/^sha256:/, "")
    && a.start < b.end && b.start < a.end;
}

function position(scene: Scene) {
  return scene.position === "first" ? -1 : scene.position === "last" ? 1 : 0;
}

function pacingWeight(brief: CreativeBrief, scene: Scene) {
  const inferred = brief.inferences.find(i => i.accepted && i.field === `direction.scenes.${scene.sceneId}.pacing`);
  switch ((scene.pacing ?? inferred?.value)?.trim().toLowerCase()) {
    case "measured": return 2;
    case "unhurried": return 3;
    case "deliberate": return 4;
    default: return 1;
  }
}

/** Pure planning over supplied evidence. The caller verifies media and revision bindings. */
export function planBriefScenes(brief: CreativeBrief, frameDuration: RationalTime) {
  const review = reviewCreativeBrief(brief);
  const frames = frameCounter(frameDuration);
  const conflicts: SceneConflict[] = [];
  for (const conflict of review.conflicts ?? []) {
    if (conflict.kind === "order") conflicts.push({ kind: "order", sceneIds: conflict.sceneIds,
      suggestion: `Choose one ${conflict.position} scene before planning.` });
  }
  const required = new Set(brief.requiredContent);
  const ordered: Scene[] = brief.direction ? [...brief.direction.scenes].sort((a, b) => position(a) - position(b))
    : [...required].map(event => ({ sceneId: "event-" + createHash("sha256").update(event).digest("hex"),
      purpose: event, requires: [event] }));
  const missing = new Set<string>();
  const assigned = new Map<string, string>();
  const forbidden = brief.sourceCoverage.filter(c => brief.excludedContent.includes(c.requirement));
  const used: { sceneId: string; evidence: Evidence }[] = [];
  const rows = ordered.map((scene, index) => {
    const { sceneId, purpose } = scene;
    const events = (scene.requires ?? []).map(requirement => {
      const previous = assigned.get(requirement);
      if (previous) conflicts.push({ kind: "duplicate", sceneIds: [previous, sceneId], suggestion: "Assign each action once." });
      assigned.set(requirement, sceneId);
      const ranges = brief.sourceCoverage.filter(c => c.requirement === requirement && c.sourceDigest);
      const candidates = ranges.filter(range => !forbidden.some(other => overlaps(range, other)));
      const excluded = brief.excludedContent.includes(requirement) || (ranges.length > 0 && !candidates.length);
      if (excluded || !candidates.length) {
        missing.add(requirement);
        return { requirement, status: excluded ? "excluded" as const : "missing" as const };
      }
      if (candidates.length > 1) {
        conflicts.push({ kind: "ambiguous", sceneIds: [sceneId], suggestion: "Select one verified range for this event." });
        return { requirement, status: "ambiguous" as const, candidates: structuredClone(candidates) };
      }
      const evidence = structuredClone(candidates[0]!);
      const overlap = used.find(other => overlaps(evidence, other.evidence));
      if (overlap) conflicts.push({ kind: "overlap", sceneIds: [overlap.sceneId, sceneId],
        suggestion: "Provide disjoint source ranges to avoid reuse." });
      used.push({ sceneId, evidence });
      return { requirement, status: "candidate" as const, evidence, capacityFrames: frames(evidence.end, "down", evidence.start) };
    });
    const minimumFrames = Math.max(1, events.length, frames(scene.minSeconds ?? 0, "up"));
    const capacityFrames = sum(events.map(e => e.capacityFrames ?? 0));
    if (!events.length || events.some(e => !e.capacityFrames)) {
      conflicts.push({ kind: "coverage", sceneIds: [sceneId], suggestion: "Supply a non-excluded range of at least one frame per event." });
    } else if (capacityFrames < minimumFrames) {
      conflicts.push({ kind: "capacity", sceneIds: [sceneId], shortfallFrames: minimumFrames - capacityFrames,
        suggestion: "Extend this scene's evidence or revise its minimum." });
    }
    return { sceneId, purpose, proposedOrder: index + 1, events, minimumFrames, capacityFrames, weight: pacingWeight(brief, scene) };
  });
  for (const event of required) if (!assigned.has(event)) missing.add(event);
  if (!rows.length || missing.size) conflicts.push({ kind: "coverage", sceneIds: [],
    suggestion: "Assign missing events and verify their evidence or revise the brief." });
  const minimumFrames = sum(rows.map(r => r.minimumFrames));
  const capacityFrames = sum(rows.map(r => r.capacityFrames));
  const lower = Math.max(1, frames(brief.durationSeconds.min, "nearest"));
  const upper = Math.max(1, frames(brief.durationSeconds.max, "nearest"));
  const targetFrames = Math.max(lower, Math.min(upper, capacityFrames));
  const sceneIds = rows.map(r => r.sceneId);
  if (minimumFrames > upper) conflicts.push({ kind: "minimum", sceneIds, shortfallFrames: minimumFrames - upper,
    suggestion: `Allow at least ${minimumFrames} frames or revise the scene minima.` });
  if (capacityFrames < lower) conflicts.push({ kind: "capacity", sceneIds, shortfallFrames: lower - capacityFrames,
    suggestion: "Supply additional non-overlapping footage or reduce the requested duration." });
  const budgets = conflicts.length ? undefined : distribute(rows, targetFrames - minimumFrames);
  return { frameDuration: { ...frameDuration }, targetFrames, minimumFrames, capacityFrames,
    ...(budgets ? { totalFrames: sum([...budgets.values()]) } : {}),
    scenes: rows.map(row => ({ ...row, ...(budgets ? { budgetFrames: budgets.get(row.sceneId)! } : {}) })),
    missingEvents: [...missing], conflicts };
}
