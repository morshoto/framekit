import { chooseTakes, selectionReport, type VisualReviewPolicy } from "./visual-review.js";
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

export interface ReviewedWindow {
  frameId: string;
  start: number;
  end: number;
}

// Windows are issued by the motion reviewer. Keep the original observation
// untouched so callers can distinguish the anchor frame from the reviewed span.
export function selectObservedTakes(actions: string[], shots: ReturnType<typeof planObservedActions>["shots"],
  observations: VisualObservation[], policy: VisualReviewPolicy, windows: ReviewedWindow[]) {
  const excluded = new Set(policy.excludedLabels?.map(label => label.toLowerCase()));
  const byFrame = new Map(windows.map(window => [window.frameId, window]));
  const blocked = observations.flatMap(row => {
    if (row.kind !== "interpretation" || !excluded.has(row.label.toLowerCase())) return [];
    const { start, end } = byFrame.get(row.frameId) ?? row;
    return [{ sourceDigest: row.sourceDigest, start, end }];
  });
  const candidates = shots.flatMap(shot => {
    const row = shot.observation;
    const action = actions.find(label => label.toLowerCase() === row.label.toLowerCase());
    if (!action) return [];
    const window = byFrame.get(row.frameId);
    const { start, end } = window ?? row;
    if (blocked.some(other => other.sourceDigest === row.sourceDigest && start < other.end && other.start < end)) return [];
    return [{ mediaId: row.mediaId, sourceDigest: row.sourceDigest, action, startFrame: start, endFrame: end,
      frameRate: { value: row.timebase.timescale, timescale: row.timebase.value }, confidence: row.confidence,
      timing: window ? "playback" as const : "frame" as const, frameId: row.frameId }];
  });
  const chosen = chooseTakes(actions, candidates, policy);
  const report = selectionReport(actions, candidates, chosen, policy);
  const selected = chosen.map(take => {
    const shot = shots.find(item => item.observation.frameId === take.frameId && item.observation.mediaId === take.mediaId)!;
    if (take.timing === "frame") return shot;
    const { observation, visualEvidence: _anchor, ...rest } = shot;
    const startTime = visualSourceTime(observation, take.startFrame);
    const endTime = visualSourceTime(observation, take.endFrame);
    const durationTime = { value: String(BigInt(take.endFrame - take.startFrame) * BigInt(observation.timebase.value)),
      timescale: observation.timebase.timescale };
    return { ...rest, observation, range: { startTime, durationTime, start: Number(startTime.value) / Number(startTime.timescale),
      end: Number(endTime.value) / Number(endTime.timescale) },
      rationale: "Reviewer confirmed continuous source playback around " + observation.frameId + " for " + take.action };
  });
  // Discovery bounds are presentation ticks, not frame numbers (especially for VFR).
  const alternatives = report.alternatives.map(({ startFrame, endFrame, frameRate, ...take }) => ({
    ...take, start: startFrame, end: endFrame, timebase: { value: frameRate.timescale, timescale: frameRate.value },
  }));
  return { shots: selected, report: { ...report, alternatives } };
}
