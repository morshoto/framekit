import { visualSourceTime, type VisualDiscovery } from "../domain/visual-observations.js";
import { decimalSeconds, parseRational } from "../timeline/rational-time.js";

/** Round inward on the first-video-relative clock, including for VFR sources. */
export function storyboardTickBounds(range: { start: number; end: number }, clock: Pick<VisualDiscovery["metadata"], "timebase" | "startPts" | "containerStartMicros">) {
  const origin = parseRational(visualSourceTime(clock, 0), "INVALID_TARGET");
  const tick = parseRational(clock.timebase, "INVALID_TARGET");
  if (tick.value <= 0n || !Number.isFinite(range.start) || !Number.isFinite(range.end)
      || range.start < 0 || range.end <= range.start) throw new Error("INVALID_TARGET: invalid storyboard range");
  function ticks(seconds: number, up: boolean) {
    const time = decimalSeconds(seconds);
    const relative = time.value * origin.timescale - origin.value * time.timescale;
    if (relative <= 0n) return 0;
    const denominator = time.timescale * origin.timescale * tick.value;
    const count = Number((relative * tick.timescale + (up ? denominator - 1n : 0n)) / denominator);
    if (!Number.isSafeInteger(count)) throw new Error("INVALID_TARGET: unsafe storyboard timestamp");
    return count;
  }
  return { start: ticks(range.start, true), end: ticks(range.end, false) };
}

type ScenePlan = ReturnType<typeof import("./scene-plan.js").planBriefScenes>;
interface StoryboardPanel {
  sceneId?: string;
  purpose: string;
  proposedOrder?: number;
  budgetFrames?: number;
  requirement?: string;
  status: "candidate" | "missing" | "uncertain" | "excluded";
  evidence?: import("./creative-brief.js").CreativeBrief["sourceCoverage"][number];
  suggestion: string;
}

/** Preserve empty slots and unassigned requirements. Never search for a substitute. */
export function storyboardPanels(plan: ScenePlan): StoryboardPanel[] {
  const panels: StoryboardPanel[] = [];
  const assigned = new Set<string>();
  const disputed = new Set(plan.conflicts.filter(c => c.kind === "duplicate" || c.kind === "overlap").flatMap(c => c.sceneIds));
  for (const { sceneId, purpose, proposedOrder, budgetFrames, events } of plan.scenes) {
    const scene = { sceneId, purpose, proposedOrder, budgetFrames };
    if (!events.length) panels.push({ ...scene, status: "missing", suggestion: `Film or identify footage for “${purpose}” and assign its event.` });
    for (const { requirement, status, evidence } of events) {
      assigned.add(requirement);
      const slot = { ...scene, requirement };
      if (status === "excluded") {
        panels.push({ ...slot, status, suggestion: `Resolve the exclusion for “${requirement}” before choosing footage.` });
      } else if (status === "missing") {
        panels.push({ ...slot, status, suggestion: `Film “${requirement}” or register a verified range showing it.` });
      } else if (!evidence || disputed.has(sceneId)) {
        panels.push({ ...slot, status: "uncertain", suggestion: `Choose a unique, non-overlapping source range for “${requirement}”.` });
      } else {
        panels.push({ ...slot, evidence, status: "candidate", suggestion: `Review the action “${requirement}” in motion before placing the shot.` });
      }
    }
  }
  for (const requirement of plan.missingEvents) {
    if (!assigned.has(requirement)) panels.push({ requirement, purpose: requirement, status: "missing",
      suggestion: `Assign “${requirement}” to a scene and identify or film its footage.` });
  }
  return panels;
}
