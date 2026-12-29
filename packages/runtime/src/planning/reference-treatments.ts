import { distribute, frameCounter, type planBriefScenes } from "./scene-plan.js";
import { storyboardTickBounds } from "./storyboard.js";

export interface ReferenceStyle {
  shotSeconds: number[];
  medianSeconds: number;
  cutsPerMinute: number;
  framing: { left: number; center: number; right: number; unknown: number };
  uncertainty: string[];
}

/** Only timing statistics enter allocation. Every shot starts within a verified event. */
export function planReferenceTreatments(plan: ReturnType<typeof planBriefScenes>, minimumSeconds: number,
  style: Pick<ReferenceStyle, "medianSeconds" | "shotSeconds">) {
  if (!plan.totalFrames || plan.conflicts.length) throw new Error("TREATMENT_UNAVAILABLE: resolve scene conflicts and missing events");
  const grid = plan.frameDuration;
  const count = frameCounter(grid);
  const time = (frames: number) => ({ value: String(BigInt(frames) * BigInt(grid.value)), timescale: grid.timescale });
  const scenes = plan.scenes.map(scene => {
    const events = scene.events.map(event => {
      const evidence = event.evidence!;
      const { start, end } = storyboardTickBounds(evidence, { timebase: grid, startPts: 0, containerStartMicros: 0 });
      if (end <= start) throw new Error("TREATMENT_UNAVAILABLE: event has no complete frame");
      return { sceneId: event.requirement, minimumFrames: 1, capacityFrames: end - start, weight: 1, start, evidence };
    });
    const capacityFrames = events.reduce((sum, e) => sum + e.capacityFrames, 0);
    if (capacityFrames < scene.minimumFrames) throw new Error("TREATMENT_UNAVAILABLE: insufficient aligned scene footage");
    return { ...scene, events, capacityFrames };
  });
  const minimum = Math.max(plan.minimumFrames, count(minimumSeconds, "nearest"));
  const maximum = Math.min(plan.totalFrames, scenes.reduce((sum, s) => sum + s.capacityFrames, 0));
  if (maximum < minimum) throw new Error("TREATMENT_UNAVAILABLE: insufficient aligned source coverage");
  const shotCount = scenes.reduce((sum, s) => sum + s.events.length, 0);
  const target = (factor: number) => Math.max(minimum, Math.min(maximum, count(style.medianSeconds * shotCount * factor, "nearest")));
  let calm = target(1.25);
  let social = target(0.75);
  if (calm === social && maximum > minimum) {
    const step = Math.max(1, Math.round(calm / 5));
    calm = Math.min(maximum, calm + step);
    social = Math.max(minimum, social - step);
  }
  const candidates = (["calm", "social"] as const).map(name => {
    const totalFrames = name === "calm" ? calm : social;
    const emphasis = (i: number, size: number) => name === "calm" ? size - i : i + 1;
    const weighted = scenes.map((scene, i) => {
      const rhythm = style.shotSeconds[i % style.shotSeconds.length]! / style.medianSeconds;
      return { ...scene, weight: scene.weight * emphasis(i, scenes.length) * Math.max(1, Math.round(10 * Math.min(4, rhythm))) };
    });
    const budgets = distribute(weighted, totalFrames - plan.minimumFrames);
    const shots = scenes.flatMap(scene => {
      const events = scene.events.map((event, i) => ({
        ...event, weight: emphasis(i, scene.events.length),
      }));
      const sizes = distribute(events, budgets.get(scene.sceneId)! - events.length);
      return scene.events.map(event => {
        const frames = sizes.get(event.sceneId)!;
        return { sceneId: scene.sceneId, purpose: scene.purpose, evidence: event.evidence, frames,
          sourceStartTime: time(event.start), durationTime: time(frames) };
      });
    });
    return { name, totalFrames, shots,
      rationale: `Reference median ${style.medianSeconds}s. Target ${name === "calm" ? "125% with longer opening holds" : "75% with a quicker opening"} within brief and footage limits. Repeat the reference shot pattern across scenes.`,
      tradeoff: name === "calm" ? "More space for context can delay the payoff." : "Earlier cuts can reduce time to read details.",
    };
  });
  if (candidates[0]!.shots.every((shot, i) => shot.frames === candidates[1]!.shots[i]!.frames)) {
    throw new Error("TREATMENT_UNAVAILABLE: loosen duration or scene constraints for distinct rhythms");
  }
  return candidates;
}
