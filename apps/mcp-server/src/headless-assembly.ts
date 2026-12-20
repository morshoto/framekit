import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { chooseBriefSequence, type ActivityAnalyzer, type ContextRevision, type RoughCutPlan } from "@framekit/runtime";
import { assertCreativeBriefProjectBinding, type HeadlessProjectWorkflow, type HeadlessCreativeBriefService } from "@framekit/headless-application";
import { queryHeadlessEvents } from "./headless-events.js";
import type { McpServerOptions } from "./server.js";

const phrase = z.string().trim().min(1).max(160);
export const assemblyOptions = z.object({
  mediaIds: z.array(z.string().min(1)).min(1).max(32),
  events: z.array(z.object({ name: phrase, phrases: z.array(phrase).min(1).max(4), optional: z.boolean().optional(), mode: z.enum(["complete", "highlight", "between-holds"]).optional() }).strict()).min(1).max(12),
}).strict();
const planner = "framekit.visual-sequence";
type Target = { projectId: string; sequenceId: string; expectedRevision: ContextRevision };
type Services = { activity?: ActivityAnalyzer; projects: HeadlessProjectWorkflow; briefs: HeadlessCreativeBriefService; storage: McpServerOptions["analysisEvidence"] };

export async function planSequence({ projects, briefs, storage, activity }: Services, target: Target,
  options: z.infer<typeof assemblyOptions>, signal: AbortSignal) {
  const { record } = await briefs.inspect(target);
  const project = await projects.open(target.projectId);
  if (project.timeline.sequence.occurrences.length || project.timeline.sequence.storyElements.length || project.timeline.sequence.titles?.length)
    throw new Error("SEQUENCE_NOT_EMPTY: assemble into an empty sequence");
  const { brief } = record;
  const missing = brief.requiredContent.filter(name => !options.events.some(event => event.name === name));
  if (missing.length) return { status: "needs-input" as const, missing, reason: "Specify search phrases for every required event." };
  const queries = [...new Set(options.events.flatMap(event => event.phrases))];
  if (queries.length > 12) throw new Error("EVENT_QUERY_BUDGET: use up to 12 distinct phrases");
  const boundedTake = options.events.some(event => event.mode === "between-holds");
  if (boundedTake && (options.events.length !== 1 || options.mediaIds.length !== 1 || !activity))
    return { status: "needs-input" as const, reason: "Select a single continuous take with activity analysis available." };
  const search = await queryHeadlessEvents(projects, storage, { ...target, mediaIds: options.mediaIds, queries, k: 10, selectRanges: true, excludedContent: brief.excludedContent, completePhrases: new Set(options.events.filter(e => e.mode === "complete").flatMap(e => e.phrases)), ...(boundedTake ? { activity } : {}) }, signal);
  const frame = project.timeline.sequence.frameDuration;
  const step = Number(frame.value) / Number(frame.timescale);
  const seconds = (n: number) => Number(BigInt(n) * BigInt(frame.value)) / Number(frame.timescale);
  const time = (n: number) => ({ value: String(BigInt(n) * BigInt(frame.value)), timescale: frame.timescale });
  const alternatives = options.events.map(event => {
    const candidates = search.events.filter(group => event.phrases.includes(group.query)).flatMap(group => group.results.flatMap(hit => {
      if (!("selection" in hit) || hit.selection.status !== "proposed" || !("range" in hit.selection)) return [];
      const { firstFrame, endFrameExclusive, protected: spans, range } = hit.selection;
      let protectedStart = Math.min(...[spans.action, ...spans.speech].map(span => Math.floor(span.start / step + 1e-8)));
      let protectedEnd = Math.max(...[spans.action, ...spans.speech].map(span => Math.ceil(span.end / step - 1e-8)));
      const highlight = event.mode === "highlight";
      if (highlight) {
        // Only an explicitly repeatable action may be excerpted. No known speech can be shortened.
        const minimum = Math.ceil(1.5 / step - 1e-8);
        if (spans.speech.length || protectedEnd - protectedStart < minimum) return [];
        protectedStart += Math.floor((protectedEnd - protectedStart - minimum) / 2);
        protectedEnd = protectedStart + minimum;
      }
      const risks = hit.selection.quality.filter(flag => flag.start < range.end && flag.end > range.start
        && flag.confidence >= 0.8 && flag.kind !== "blur");
      const score = hit.score - Math.min(0.15, risks.length * 0.05);
      return [{ id: JSON.stringify([hit.mediaId, firstFrame, endFrameExclusive]), digest: hit.sourceDigest.replace(/^sha256:/, ""),
        start: firstFrame, end: endFrameExclusive, protectedStart, protectedEnd, score, hit, query: group.query, risks, highlight }];
    }));
    const unique = new Map<string, typeof candidates[number]>();
    for (const candidate of candidates.sort((a,b) => b.score - a.score)) if (!unique.has(candidate.id)) unique.set(candidate.id, candidate);
    return { name: event.name, required: !event.optional || brief.requiredContent.includes(event.name), candidates: [...unique.values()].slice(0, 32) };
  });
  const result = chooseBriefSequence(alternatives, Math.ceil(brief.durationSeconds.min / step - 1e-8), Math.floor(brief.durationSeconds.max / step + 1e-8));
  const latest = (await briefs.inspect(target)).record;
  if (!isDeepStrictEqual(record, latest)) throw new Error("STALE_BRIEF: brief changed during assembly");
  if (result.status === "needs-input") return { ...result, unavailable: search.unavailable,
    coverage: alternatives.map(group => ({ event: group.name, candidates: group.candidates.length })) };
  const shots = result.shots.map(({ take, start, end, event }, index) => ({
    order: index + 1, sourceIdentity: take.hit.ref.source,
    range: { start: seconds(start), end: seconds(end), startTime: time(start), durationTime: time(end - start) },
    confidence: take.hit.confidence, matchedProperties: [event, take.query],
    rationale: event + " — " + take.hit.observation.label + (take.highlight
      ? ". Representative excerpt of an agent-designated sustained action. Check both edges."
      : "activity" in take.hit ? ". Retain continuous activity between measured silent holds. Verify intent."
      : ". Full observed action retained within the frame budget."),
  }));
  const coverage = shots.map(shot => ({ requirement: shot.matchedProperties[0]!, sourceId: shot.sourceIdentity.mediaId,
    sourceDigest: shot.sourceIdentity.sourceDigest, start: shot.range.start, end: shot.range.end }));
  const satisfied = brief.sourceCoverage.every(required => coverage.some(row => row.sourceId === required.sourceId
    && row.requirement === required.requirement && row.start <= required.start && row.end >= required.end
    && row.sourceDigest?.replace(/^sha256:/, "") === required.sourceDigest?.replace(/^sha256:/, "")));
  if (!satisfied) return { status: "needs-input" as const, reason: "Proposed shots do not preserve registered brief coverage.", coverage };
  const evidence = result.shots.map(({ take }) => ({ visual: take.hit.ref, ...("activity" in take.hit && take.hit.activity ? { activity: take.hit.activity } : {}), ...("speechRef" in take.hit && take.hit.speechRef ? { speech: take.hit.speechRef } : {}) }));
  const plan = { planner: { id: planner, version: 1 }, revision: target.expectedRevision,
    query: { query: brief.theme, assembly: { options, briefDigest: record.digest, evidence } }, shots,
    warnings: ["Review continuity, speech and sampled action boundaries before approval.",
      ...(result.bounded ? ["Candidate search reached its state budget."] : [])] } satisfies RoughCutPlan & { query: { assembly: unknown } };
  return { status: "proposed" as const, plan, coverage, briefState: record.state, unavailable: search.unavailable,
    attribution: { eventOrderAndPhrases: "agent", requirements: "creative brief", observations: "visual model", rangeAndTakeSelection: "Framekit" },
    durationSeconds: seconds(result.shots.reduce((sum, shot) => sum + shot.end - shot.start, 0)),
    alternatives: alternatives.map(group => ({ event: group.name, takes: group.candidates.map(take => ({
      mediaId: take.hit.mediaId, sourceRange: [seconds(take.start), seconds(take.end)], score: take.score,
      observation: take.hit.observation, confidence: take.hit.confidence, risks: take.risks, uncertainty: take.hit.uncertainty,
      reason: result.shots.some(item => item.event === group.name && item.take.id === take.id)
        ? "SELECTED_FOR_COVERAGE" : "ALTERNATE_NOT_SELECTED_WITHIN_JOINT_BUDGET",
    })) })) };
}

/** Recompute the exact proposal for #505. A binding never replaces approval of the preview digest. */
export async function verifySequence(services: Services, target: Target, plan: RoughCutPlan, signal: AbortSignal) {
  const binding = (plan.query as Record<string, unknown>).assembly;
  if (plan.planner.id !== planner && binding === undefined) return;
  const { options } = z.object({ options: assemblyOptions }).parse(binding);
  const current = await planSequence(services, target, options, signal);
  if (current.status !== "proposed" || !isDeepStrictEqual(current.plan, plan))
    throw new Error("STALE_ASSEMBLY: evidence, brief or proposed sequence changed");
  const { record, sourceCoverage } = await services.briefs.inspect(target);
  if (record.state !== "accepted" || record.digest !== current.plan.query.assembly.briefDigest || !record.projectBinding || sourceCoverage !== "matched")
    throw new Error("BRIEF_NOT_ACCEPTED: review and accept the current brief and coverage");
  assertCreativeBriefProjectBinding(record.projectBinding, await services.projects.open(target.projectId));
}
