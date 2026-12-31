import { sameMediaSourceIdentity, type MediaUnderstanding, type RoughCutPlan } from "../domain/media.js";
import type { ContextRevision, RationalTime } from "../domain/primitives.js";
import type { TimelineIrMediaMetadata } from "../timeline/editing-session.js";

interface Selection {
  mediaId: string;
  sourceDigest: string;
  action: string;
  startFrame: number;
  endFrame: number;
}

export interface VisualTake extends Selection {
  frameId?: string;
  timing?: "frame" | "playback";
  confidence: number | null;
  frameRate: RationalTime;
}

/** Host-side options for an already interpreted brief. This does not parse user prose. */
export interface VisualReviewPolicy {
  maxShots?: number;
  targetSeconds?: number;
  optionalActions?: readonly string[];
  excludedLabels?: readonly string[];
}

interface Sequence {
  shots: (VisualTake & { position: number })[];
  joins: number;
  required: number;
  uncertain: number;
  duration: number;
  confidence: number;
}

const seconds = (shot: VisualTake) => (shot.endFrame - shot.startFrame)
  * Number(shot.frameRate.timescale) / Number(shot.frameRate.value);
const singleFrame = (shot: VisualTake) => shot.timing === "frame" || (!shot.timing && shot.endFrame - shot.startFrame === 1);
const uncertain = (shot: VisualTake) => singleFrame(shot) || !shot.confidence;
const digest = (shot: VisualTake) => shot.sourceDigest.replace(/^sha256:/, "");
const joinsAtCut = (left?: VisualTake, right?: VisualTake) => left && right && left.mediaId === right.mediaId
  && digest(left) === digest(right) && left.endFrame === right.startFrame ? 1 : 0;
const overlaps = (a: VisualTake, b: VisualTake) => digest(a) === digest(b)
  && a.startFrame < b.endFrame && b.startFrame < a.endFrame;

// Keep a bounded set of alternatives so a high-ranked early take cannot routinely
// consume the only observation for a later action. Keep whole observed ranges.
export function chooseTakes(actions: string[], candidates: VisualTake[], policy: VisualReviewPolicy) {
  if (policy.maxShots !== undefined && (!Number.isSafeInteger(policy.maxShots) || policy.maxShots < 1)) {
    throw new Error("INVALID_VISUAL_REVIEW: expected a positive shot limit");
  }
  const target = policy.targetSeconds;
  const width = 64;
  let beam: Sequence[] = [{ shots: [], joins: 0, required: 0, uncertain: 0, duration: 0, confidence: 0 }];
  // Reserve required takes before considering cutaways. Start with the fewest
  // alternatives so pruning cannot discard a rare action for an abundant one.
  const groups = actions.map((action, position) => ({ position, required: !policy.optionalActions?.some(label => label.toLowerCase() === action.toLowerCase()),
    options: candidates.filter(c => c.action.toLowerCase() === action.toLowerCase()) }));
  groups.sort((a, b) => Number(b.required) - Number(a.required) || a.options.length - b.options.length);
  // Reserve the shortest whole take for each later required action with
  // evidence. This estimate only ranks partial cuts and never extends a shot.
  const budget = groups.map(() => ({ seconds: 0, count: 0 }));
  for (let i = groups.length - 2; i >= 0; i--) {
    const { required, options } = groups[i + 1]!;
    const later = budget[i + 1]!;
    budget[i] = target !== undefined && required && options.length
      ? { seconds: later.seconds + options.reduce((min, take) => Math.min(min, seconds(take)), Infinity),
        count: later.count + 1 }
      : later;
  }
  for (const [i, { position, required, options }] of groups.entries()) {
    const { seconds: reservedSeconds, count: remainingRequired } = budget[i]!;
    const deviation = (s: Sequence) => {
      if (target === undefined) return 0;
      const fits = s.shots.length + remainingRequired <= (policy.maxShots ?? Infinity);
      return Math.abs(s.duration + (fits ? reservedSeconds : 0) - target);
    };
    const compare = (a: Sequence, b: Sequence) => b.required - a.required
      || a.uncertain - b.uncertain
      || deviation(a) - deviation(b)
      || b.shots.length - a.shots.length
      || b.confidence - a.confidence
      || b.joins - a.joins;
    const prune = (rows: Sequence[]) => {
      rows.sort(compare);
      if (!remainingRequired || rows.length <= width) return rows.slice(0, width);
      // The shortest suffix is only an estimate. Keep the best representative
      // of other durations among equally supported plans for a longer ending.
      const best = rows[0]!;
      const durations = new Set<number>();
      const keep = new Set<Sequence>();
      // A duration variant can displace the only prefix compatible with a
      // required ending. Protect the highest ranked prefix with a viable
      // option for each remaining action before diversifying the shortlist.
      const laterGroups = groups.slice(i + 1).filter(group => group.required && group.options.length);
      const viable = rows.slice(0, width).find(row => row.required === best.required
        && row.shots.length + remainingRequired <= (policy.maxShots ?? Infinity)
        && laterGroups.every(group => group.options.some(take => !row.shots.some(shot => overlaps(shot, take)))));
      if (viable) keep.add(viable);
      for (const row of rows) {
        if (row.required !== best.required || row.uncertain !== best.uncertain || keep.size >= width) break;
        const ticks = Math.round(row.duration * 1_000_000);
        if (durations.has(ticks)) continue;
        durations.add(ticks);
        keep.add(row);
      }
      for (const row of rows) {
        if (keep.size >= width) break;
        keep.add(row);
      }
      return rows.filter(row => keep.has(row));
    };
    let next = [...beam];
    for (const prior of beam) {
      if (prior.shots.length >= (policy.maxShots ?? Infinity)) continue;
      // Groups are ranked by scarcity. Insert in playback order, replacing
      // the former neighbors' join if a later group fills their gap.
      const after = prior.shots.findIndex(other => other.position > position);
      const index = after < 0 ? prior.shots.length : after;
      const left = prior.shots[index - 1];
      const right = prior.shots[index];
      for (const take of options) {
        // Periodic pruning bounds temporary storage even for dense observations.
        if (next.length >= width * 4) next = prune(next);
        if (prior.shots.some(other => overlaps(other, take))) continue;
        const joins = prior.joins - joinsAtCut(left, right) + joinsAtCut(left, take) + joinsAtCut(take, right);
        const shots = prior.shots.slice();
        shots.splice(index, 0, { ...take, action: actions[position]!, position });
        next.push({ joins, shots, required: prior.required + Number(required),
          uncertain: prior.uncertain + Number(uncertain(take)), duration: prior.duration + seconds(take),
          confidence: prior.confidence + (take.confidence ?? 0) });
      }
    }
    beam = prune(next);
  }
  return beam[0]!.shots;
}

function frameTime(frame: number, rate: RationalTime): RationalTime {
  return { value: String(BigInt(frame) * BigInt(rate.timescale)), timescale: rate.value };
}

/** Only timed observations can support an action. File-wide tags do not locate a shot. */
export function planVisualReview(
  inputs: { understanding: MediaUnderstanding; metadata: TimelineIrMediaMetadata }[],
  revision: ContextRevision,
  actions: string[],
  selections?: Selection[],
  policy: VisualReviewPolicy = {},
) {
  if (policy.targetSeconds !== undefined && (!Number.isFinite(policy.targetSeconds) || policy.targetSeconds <= 0)) {
    throw new Error("INVALID_VISUAL_REVIEW: expected a positive target duration");
  }
  if (selections && policy.maxShots !== undefined && selections.length > policy.maxShots) {
    throw new Error("INVALID_VISUAL_SELECTION: selections exceed maxShots");
  }
  const ranked: VisualTake[] = [];
  const blocked: VisualTake[] = [];
  const excluded = new Set(policy.excludedLabels?.map(label => label.trim().toLowerCase()));
  const sources = inputs.map(({ understanding, metadata }) => {
    const { mediaId, sourceIdentity, visual, semantic } = understanding;
    const rate = metadata.streams.find(stream => stream.kind === "video")?.frameRate;
    const audio = metadata.streams.some(stream => stream.kind === "audio")
      ? semantic.audio ?? "unanalyzed" : "absent";
    const fps = rate && Number(rate.value) / Number(rate.timescale);
    const analyzed = understanding.analysis.find(a => a.capability === "visual" && a.status === "analyzed")?.provenance;
    const current = analyzed && sameMediaSourceIdentity(analyzed.source, sourceIdentity)
      && sourceIdentity.mediaId === mediaId && understanding.analysisRevision.id === revision.id
      && understanding.analysisRevision.sequence === revision.sequence
      && understanding.analysisRevision.timestamp === revision.timestamp;
    const status = !rate || !fps || fps <= 0 || !Number.isFinite(fps) || metadata.stillImage
      ? "unsupported-frame-rate" : !visual || !current ? "unavailable" : "analyzed";
    if (status === "analyzed" && visual && analyzed && rate && fps && sourceIdentity.sourceDigest) {
      const observations = [...visual.scenes, ...visual.subjects];
      for (const item of observations) {
        const action = actions.find(value => value.toLowerCase() === item.label?.trim().toLowerCase());
        if (item.start === undefined || item.end === undefined || item.end <= item.start || !Number.isFinite(item.start)
          || !Number.isFinite(item.end) || item.start < 0 || item.end > (sourceIdentity.duration ?? 0)
          || (item.confidence !== undefined && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1))) continue;
        if (analyzed.ranges.length && !analyzed.ranges.some(r => r.start <= item.start! && item.end! <= r.end)) continue;
        const label = item.label?.trim().toLowerCase();
        if (label && excluded.has(label)) {
          // Protect every touched frame, across all registrations of these bytes.
          blocked.push({ mediaId, sourceDigest: sourceIdentity.sourceDigest, action: label,
            startFrame: Math.floor(item.start * fps + 1e-8), endFrame: Math.ceil(item.end * fps - 1e-8),
            frameRate: rate, confidence: item.confidence ?? null });
        }
        if (!action) continue;
        // Round inward so a proposed cut never extends past the analyzed interval.
        const startFrame = Math.max(0, Math.ceil(item.start * fps - 1e-8));
        const endFrame = Math.floor(item.end * fps + 1e-8);
        if (endFrame <= startFrame || !Number.isSafeInteger(endFrame)) continue;
        ranked.push({ mediaId, sourceDigest: sourceIdentity.sourceDigest, action, startFrame, endFrame,
          frameRate: rate, confidence: item.confidence ?? null });
      }
    }
    return { mediaId, audio, visual: status, motion: visual?.motion ?? null };
  });
  ranked.sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1)
    || digest(a).localeCompare(digest(b)) || a.startFrame - b.startFrame || a.endFrame - b.endFrame
    || a.mediaId.localeCompare(b.mediaId));
  const candidates: VisualTake[] = [];
  for (const shot of ranked) {
    if (blocked.some(span => overlaps(span, shot))) continue;
    if (candidates.some(other => digest(other) === digest(shot) && other.action === shot.action
      && Math.min(other.endFrame, shot.endFrame) - Math.max(other.startFrame, shot.startFrame)
        >= 0.9 * Math.max(other.endFrame - other.startFrame, shot.endFrame - shot.startFrame))) continue;
    candidates.push(shot);
  }
  const missingActions = actions.filter(action => !candidates.some(c => c.action.toLowerCase() === action.toLowerCase()));
  const chosen = selections ? selections.map(selection => {
    const match = candidates.find(c => c.mediaId === selection.mediaId && c.sourceDigest === selection.sourceDigest
      && c.action.toLowerCase() === selection.action.toLowerCase() && c.startFrame <= selection.startFrame && selection.endFrame <= c.endFrame);
    if (!match || !Number.isSafeInteger(selection.startFrame) || !Number.isSafeInteger(selection.endFrame)
      || selection.startFrame >= selection.endFrame) throw new Error("INVALID_VISUAL_SELECTION: select a nonempty interval within a current candidate");
    return { ...match, startFrame: selection.startFrame, endFrame: selection.endFrame };
  }) : chooseTakes(actions, candidates, policy);
  const warnings = missingActions.map(action => `Missing visual evidence for ${action}`);
  const remaining = chosen.map(shot => shot.action);
  for (const action of actions) {
    const index = remaining.findIndex(label => label.toLowerCase() === action.toLowerCase());
    if (index >= 0) remaining.splice(index, 1);
    else if (!missingActions.includes(action)) {
      warnings.push(`No selected take for ${action}. Review alternatives or request another distinct interval.`);
    }
  }
  for (const take of chosen) {
    if (uncertain(take)) warnings.push(`Uncertain ${take.action}. Inspect adjoining frames before inferring action boundaries.`);
  }
  const duration = chosen.reduce((sum, shot) => sum + seconds(shot), 0);
  if (policy.targetSeconds !== undefined && Math.abs(duration - policy.targetSeconds) > 1e-8) {
    warnings.push(`Selected duration ${duration.toFixed(3)}s vs requested ${policy.targetSeconds}s. Review alternate takes or adjust the target.`);
  }
  const plan: RoughCutPlan = {
    planner: { id: "framekit.visual-review", version: 1 }, revision, query: { capabilities: ["visual"] },
    warnings,
    shots: chosen.map(({ mediaId, action, startFrame, endFrame, frameRate, confidence }, index) => {
      const { sourceIdentity } = inputs.find(input => input.understanding.mediaId === mediaId)!.understanding;
      const seconds = Number(frameRate.timescale) / Number(frameRate.value);
      return { order: index + 1, sourceIdentity, matchedProperties: [action], confidence: confidence ?? 0,
        rationale: `${action} (timed visual label, confidence ${confidence ?? "unknown"}). `
          + (selections ? "Selected within a reviewed take." : "Distinct source interval in requested action order."),
        range: { start: startFrame * seconds, end: endFrame * seconds,
          startTime: frameTime(startFrame, frameRate), durationTime: frameTime(endFrame - startFrame, frameRate) } };
    }),
  };
  const report = selectionReport(actions, candidates, chosen, policy);
  if (report.excludedActions.length) warnings.push("Excluded actions: " + report.excludedActions.join(", "));
  if (report.omittedActions.length && chosen.length === policy.maxShots) warnings.push("Shot limit reached. Review maxShots.");
  return { candidates, sources, missingActions, plan, ...report };
}

interface ActionEvidence {
  action?: string;
  mediaId: string;
  sourceDigest?: string;
  frameId?: string;
  uncertain: boolean;
}

/** Match each occurrence once, preserving the returned shot order even for explicit trims. */
export function describeActionCoverage(actions: string[], chosen: ActionEvidence[],
  candidates: { action: string }[] = [], policy: VisualReviewPolicy = {}) {
  const remaining = chosen.map((shot, index) => ({ shot, shotOrder: index + 1 }));
  return actions.map(action => {
    const matches = (label: string) => label.toLowerCase() === action.toLowerCase();
    const index = remaining.findIndex(({ shot }) => shot.action && matches(shot.action));
    const selected = index < 0 ? undefined : remaining.splice(index, 1)[0];
    const status = policy.excludedLabels?.some(matches) ? "excluded"
      : selected ? selected.shot.uncertain ? "ambiguous" : "supported"
      : candidates.some(take => matches(take.action)) ? "ambiguous" : "missing";
    return { action, status, shotOrder: selected?.shotOrder, mediaId: selected?.shot.mediaId,
      sourceDigest: selected?.shot.sourceDigest, frameId: selected?.shot.frameId };
  });
}

export function selectionReport(actions: string[], candidates: VisualTake[], chosen: VisualTake[], policy: VisualReviewPolicy) {
  const actionCoverage = describeActionCoverage(actions, chosen.map(shot => ({ ...shot, uncertain: uncertain(shot) })), candidates, policy);
  const omittedActions = actionCoverage.filter(row => !row.shotOrder).map(row => row.action);
  const excludedActions = actionCoverage.filter(row => row.status === "excluded").map(row => row.action);
  const reviewedDurationSeconds = chosen.reduce((sum, shot) => sum + seconds(shot), 0);
  const alternatives = candidates.filter(candidate => !chosen.some(shot => shot.action.toLowerCase() === candidate.action.toLowerCase()
    && shot.mediaId === candidate.mediaId && shot.startFrame === candidate.startFrame && shot.endFrame === candidate.endFrame))
    .map(candidate => ({ ...candidate, conflict: chosen.some(shot => overlaps(shot, candidate)) }));
  return { policy, actionCoverage, omittedActions, excludedActions, alternatives, reviewedDurationSeconds,
    durationMet: policy.targetSeconds === undefined ? null : Math.abs(reviewedDurationSeconds - policy.targetSeconds) <= 1e-8,
    rationale: "Prefer required actions, reliable timing, then proximity to the target within the shot limit. Keep distinct ranges in action order." };
}
