import type { MediaIndexEntry, MediaSourceIdentity, VisualAnalysis } from "../domain/media.js";
import type { ContextRevision } from "../domain/primitives.js";
import { visualSourceTime, type VisualObservation } from "../domain/visual-observations.js";
import { planRoughCut } from "./rough-cut.js";

/** Keep frames separate. A representative image cannot establish the duration of a hold. */
export function planObservedActions(source: MediaSourceIdentity, revision: ContextRevision,
  observations: VisualObservation[], actions: readonly string[]) {
  const normalize = (label: string) => label.trim().toLowerCase();
  const requested = new Set(actions.map(normalize));
  const entries = observations.flatMap(observation => {
    if (observation.kind !== "interpretation" || !observation.confidence
      || (requested.size && !requested.has(normalize(observation.label)))) return [];
    const { frameId: id, label, confidence, start, end, timebase, origin } = observation;
    const time = (ticks: number) => ({ value: String(BigInt(ticks) * BigInt(timebase.value)), timescale: timebase.timescale });
    const seconds = (ticks: number) => {
      const position = visualSourceTime(observation, ticks);
      return Number(position.value) / Number(position.timescale);
    };
    const range = { start: seconds(start), end: seconds(end), startTime: visualSourceTime(observation, start), durationTime: time(end - start) };
    const entry: MediaIndexEntry & { visual: VisualAnalysis } = {
      sourceIdentity: source, analysisRevision: revision.id,
      analysis: [{ capability: "visual", status: "analyzed", provenance: {
        source, ranges: [range], analyzer: { id: "framekit.visual-observation", provider: origin.kind, version: "1" },
      } }],
      semantic: { scenes: [{ value: label, confidence }], subjects: [], environments: [], moods: [], timeOfDay: [], usableRanges: [range] },
      visual: { scenes: [{ id, label, confidence, ...range }], subjects: [], keyframes: [] },
    };
    return [{ entry, observation, range }];
  });
  const plan = planRoughCut(entries.map(item => item.entry), revision, { capabilities: ["visual"], maxShots: 480 });
  const shots = plan.shots.map(shot => {
    const match = entries.find(({ range }) => range.start === shot.range.start && range.end === shot.range.end);
    if (!match) throw new Error("VISUAL_INVALID: planned range has no matching observation");
    return { ...shot, observation: match.observation, matchedProperties: [match.observation.label],
      rationale: `Reviewer interpretation of one frame: ${match.observation.label}` };
  });
  const available = shots.map(shot => normalize(shot.observation.label));
  const missingActions = actions.filter(action => {
    const index = available.indexOf(normalize(action));
    if (index < 0) return true;
    available.splice(index, 1);
    return false;
  });
  return { ...plan, shots, observations, missingActions,
    warnings: [...plan.warnings, "Interpretations require review. Source binding does not verify the label or approve an edit."] };
}
