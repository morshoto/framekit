import type { AnalysisRef } from "./analysis-evidence.js";
import type { VisualAnalysis } from "../domain/media.js";
import type { TimeRange } from "../domain/primitives.js";
import type { NarrativeCutCandidate } from "./narrative-cuts.js";

function overlaps(a: TimeRange, b: TimeRange) {
  return a.start < b.end && b.start < a.end;
}

/** Rank only already eligible removals. No visual signal can add a cut. */
export function reviewVisualAlternatives(visual: VisualAnalysis, ref: AnalysisRef,
  alternatives: { candidate: NarrativeCutCandidate; excluded?: string }[]) {
  const sampling = visual.sampling!;
  return alternatives.map(({ candidate, excluded }) => {
    const { sourceRange, sequenceRange, occurrenceId } = candidate;
    const support = { start: Math.max(sourceRange.start, ref.range.start), end: Math.min(sourceRange.end, ref.range.end) };
    const within = (range: TimeRange) => support.start < support.end && overlaps(range, support);
    const scenes = visual.scenes.filter(within).sort((a,b) => a.start - b.start);
    const subjects = visual.subjects.filter(item => item.start !== undefined && item.end !== undefined
      && within({ start: item.start, end: item.end }));
    const quality = visual.quality?.filter(within) ?? [];
    const reasons: { code: string; explanation: string; weight: number }[] = [];
    const add = (code: string, explanation: string, weight = 0) => reasons.push({ code, explanation, weight });
    if (excluded) add("PROTECTED", excluded);
    let through = sourceRange.start;
    for (const scene of scenes) {
      if (scene.start > through) break;
      through = Math.max(through, scene.end);
    }
    const covered = ref.range.start <= sourceRange.start && ref.range.end >= sourceRange.end && through >= sourceRange.end;
    const confident = covered && scenes.every(scene => (scene.confidence ?? 0) >= 0.7);
    if (!covered) add("VISUAL_GAP", "Incomplete scene coverage. Keep the speech-only score.");
    else if (!confident) add("UNCERTAIN", "Weak scene evidence. Keep the speech-only score.");
    else {
      if (scenes.some(scene => scene.cut && scene.start > sourceRange.start))
        add("SCENE_CHANGE", "Removal crosses a detected transition. Check continuity.", -0.04);
      if (scenes.some(scene => scene.motion?.label === "high"))
        add("MOTION", "High motion may indicate an action in progress.", -0.04);
      if (scenes.some(scene => scene.framing === "close-up" && subjects.some(subject =>
        subject.confidence >= 0.7 && Math.max(subject.start!, scene.start, support.start) < Math.min(subject.end!, scene.end, support.end))))
        add("SUBJECT_DETAIL", "A close-up includes a tracked subject. Review the detail before removal.", -0.02);
      if (quality.some(item => item.confidence >= 0.8 && (item.kind === "shake" || item.kind === "focus-hunting")))
        add("QUALITY_REVIEW", "Possible shake or refocusing overlaps the pause. Check for intentional movement.", 0.01);
      if (!reasons.length) add("NEUTRAL", "No supported visual preference within this speech gap.");
    }
    return { occurrenceId, sourceRange, sequenceRange, ref, sampling, sourceTimebase: visual.sourceTimebase,
      observations: { scenes, subjects, quality }, reasons, speechEvidence: candidate.evidence,
      attribution: "Framekit", confidence: candidate.confidence, uncertainty: "Sampled scenes cannot establish speech safety or artistic intent.",
      status: excluded ? "excluded" : "eligible",
      score: excluded ? null : candidate.confidence + reasons.reduce((sum, reason) => sum + reason.weight, 0) };
  }).sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.sourceRange.start - b.sourceRange.start);
}
