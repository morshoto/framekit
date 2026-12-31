import { createHash, randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { suggestMotionWindow } from "@framekit/headless-renderer";
import { reviewFields } from "./tools/frame-review-guidance.js";
import { revisionValueSchema } from "./revision-schema.js";
import { isDeepStrictEqual } from "node:util";
import { describeActionCoverage, selectObservedTakes, observationActions, VisualObservationService, validateVisualDiscovery, verifyLocalMediaSource, type VisualObservation, type ObservationDecision, type RoughCutPlan, type MediaSourceIdentity, type VisualDiscovery } from "@framekit/runtime";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

const bounds = { pageId: z.string().min(1), sourceDigest: z.string().min(1), frameId: z.string().min(1),
  start: z.number().int().nonnegative(), end: z.number().int().positive() };
const observation = <T extends z.ZodRawShape>(fields: T) => z.union([
    z.object({ ...fields, kind: z.literal("interpretation"), label: z.string().trim().min(1).max(120), confidence: z.number().min(0).max(1) }).strict(),
    z.object({ ...fields, kind: z.literal("unknown"), confidence: z.null() }).strict(),
  ]);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const observationDiagnosticsSchema = z.object({
  batchId: digest, mediaId: z.string().min(1), sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  decisions: z.array(z.object({
    id: digest, frameId: digest, targetSeconds: z.number().finite().nonnegative().optional(),
    validation: z.enum(["accepted", "duplicate", "contradiction", "wrong_media", "seek_mismatch", "invalid", "stale"]),
    decision: z.enum(Object.keys(observationActions) as (keyof typeof observationActions)[]),
    nextAction: z.enum(Object.values(observationActions)), relatedCandidateIds: z.array(digest).max(1),
  }).strict()).min(1).max(12),
}).strict();
const batchSeekGuide = "For batches, keep each original seek in observations[].targetSeconds when present and omit frameReview.targetSeconds.";
const conflicts = [
  ["cursor", "observation"], ["cursor", "replan"], ["observation", "replan"],
  ["indexOnly", "targetSeconds"], ["indexOnly", "observation"], ["indexOnly", "replan"],
  ["positions", "indexOnly"], ["positions", "cursor"], ["positions", "targetSeconds"],
  ["positions", "observation"], ["positions", "replan"],
  ["observations", "observation"], ["observations", "cursor"], ["observations", "targetSeconds"],
  ["observations", "indexOnly"], ["observations", "positions"], ["observations", "replan"],
  ["observations", "batchId"], ["batchId", "targetSeconds"],
] as const;
const requirements = [
  ["additionalMediaIds", ["indexOnly"]],
  ["supportsImages", ["positions"]],
  ["batchId", ["replan"]], ["agentDecisions", ["replan"]],
  ["timing", ["batchId", "scopeMediaIds"]],
  ["timing", ["replan"]],
  ["maxShots", ["observations", "batchId"]],
] as const;
const labels = z.array(z.string().trim().min(1).max(120)).max(100);
export const editorialPolicy = z.strictObject({
  targetSeconds: z.number().finite().positive().optional().describe("Requested total cut duration. Never extends evidence."),
  optionalActions: labels.optional().describe("Lower priority labels among the requested actions."),
  excludedLabels: labels.optional().describe("Skip these labels and any takes overlapping them."),
  maxShots: z.number().int().positive().max(480).optional().describe("Hard limit on selected shots."),
});
export function policyFrom(input: z.output<typeof editorialPolicy>) {
  const { targetSeconds, optionalActions, excludedLabels, maxShots } = input;
  return { targetSeconds, optionalActions, excludedLabels, maxShots };
}
function positionMediaId(position: { candidateId: string; mediaId?: string } | { targetSeconds: number }, fallback: string) {
  return "candidateId" in position ? position.mediaId ?? fallback : fallback;
}

export const frameReviewSchema = z.object({
  expectedRevision: revisionValueSchema.describe(reviewFields.expectedRevision),
  mediaId: z.string().min(1).describe(reviewFields.mediaId),
  actions: z.array(z.string().trim().min(1).max(120)).min(1).max(100).describe(reviewFields.actions),
  scopeMediaIds: z.array(z.string().min(1)).min(1).max(12).optional()
    .describe("Repeat the visualReview media IDs on submission and replan to exclude unrelated reviewed sources."),
  policy: editorialPolicy.optional().describe("Repeat this cut policy when submitting or replanning. Outer targetSeconds remains a seek."),
  timing: z.array(z.strictObject({ frameId: digest, playbackId: z.uuid(), confirmed: z.literal(true) })).min(1).max(12).optional()
    .describe("On batch replay or scoped replan of individual observations, confirm the label holds for the whole sourceMotion local playback after watching it. Sampled stills are insufficient."),
  additionalMediaIds: z.array(z.string().min(1).max(256)).min(1).max(11).optional()
    .describe("With indexOnly, include these distinct registered videos after mediaId. Repeat the ordered list with cursor. Use positions with each candidate’s mediaId and scopeMediaIds across sources."),
  indexOnly: z.literal(true).optional().describe("List up to 240 candidate measurements without images. Resume with cursor."),
  supportsImages: z.literal(false).optional().describe("With positions, request local files when the client cannot inspect images."),
  positions: z.array(z.union([
    z.object({ candidateId: z.string().min(1), indexId: z.string().length(64), mediaId: z.string().min(1).max(256).optional() }).strict(),
    z.object({ targetSeconds: z.number().finite().nonnegative() }).strict(),
  ])).min(1).max(12).meta({ uniqueItems: true }).optional().describe("Retrieve 1–12 distinct ordered source images by indexOnly candidate or first-video-relative seconds. For multiple sources, include scopeMediaIds and copy mediaId, indexId and candidateId per indexed position."),
  cursor: z.uuid().optional().describe("Repeat the same request with nextCursor to continue the issued sampling within 15 minutes."),
  targetSeconds: z.number().finite().nonnegative().optional().describe(reviewFields.targetSeconds + " Keep it with cursor even when the decoded frame starts earlier."),
  observations: z.array(observation({ ...bounds, pageId: digest, frameId: digest, sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    mediaId: z.string().min(1).max(256).optional(),
    targetSeconds: z.number().finite().nonnegative().optional() })).min(1).max(12).optional()
    .describe("Submit 1–12 issued frames. " + batchSeekGuide + " Returns batchId and one decision per item."),
  batchId: digest.optional().describe("With replan=true, resume this batch for the same media and revision, including after restart."),
  maxShots: z.number().int().min(1).max(12).optional().describe("Optional shot limit for batch submission or replay."),
  observation: observation(bounds).optional().describe(reviewFields.observation + " Do not use the containing measurement interval."),
  agentDecisions: z.array(z.strictObject({
    id: digest, disposition: z.enum(["selected", "rejected", "unresolved"]), reason: z.string().trim().min(1).max(500),
  })).min(1).max(480).optional().describe("On replan, annotate current observationTrace IDs with your own reasons. Returned separately from planner recommendations for this call only. Does not change shots, verify labels or approve edits."),
  replan: z.literal(true).optional().describe("Review submitted labels without issuing images or editing. Pass reviewProposal to headless.rough-cut.preview."),
}).strict().superRefine((input, context) => {
  for (const [first, second] of conflicts) {
    if (input[first] !== undefined && input[second] !== undefined) {
      context.addIssue({ code: "custom", path: [first], message: first === "observations" && second === "targetSeconds"
        ? batchSeekGuide : `omit ${second} or send it separately` });
    }
  }
  for (const [field, alternatives] of requirements) {
    if (input[field] !== undefined && !alternatives.some(key => input[key] !== undefined)) {
      context.addIssue({ code: "custom", path: [field], message: `requires ${alternatives.join(" or ")}` });
    }
  }
  if (input.positions && new Set(input.positions.map(item => JSON.stringify({ ...item, mediaId: positionMediaId(item, input.mediaId) }))).size !== input.positions.length) {
    context.addIssue({ code: "custom", path: ["positions"], message: "duplicate position; remove repeated seeks before retrying" });
  }
  if (input.positions?.some(item => positionMediaId(item, input.mediaId) !== input.mediaId
    && !input.scopeMediaIds?.includes(positionMediaId(item, input.mediaId)))) {
    context.addIssue({ code: "custom", path: ["scopeMediaIds"], message: "include every requested media ID" });
  }
  if (input.scopeMediaIds && (!input.scopeMediaIds.includes(input.mediaId)
    || input.additionalMediaIds?.some(id => !input.scopeMediaIds!.includes(id)))) {
    context.addIssue({ code: "custom", path: ["scopeMediaIds"], message: "include every requested media ID" });
  }
  if (input.policy?.maxShots !== undefined && input.maxShots !== undefined) {
    context.addIssue({ code: "custom", path: ["maxShots"], message: "specify maxShots once" });
  }
}).meta({
  not: { anyOf: [
    ...conflicts.map(pair => ({ required: [...pair] })),
    { required: ["maxShots", "policy"], properties: { policy: { required: ["maxShots"] } } },
  ] },
  allOf: requirements.map(([field, alternatives]) => ({
    if: { required: [field] },
    then: { anyOf: alternatives.map(key => ({ required: [key] })) },
  })),
});
type FrameRequest = z.output<typeof frameReviewSchema>;

const exampleReview = {
  mediaId: "video-1", actions: ["grind", "pour"],
  expectedRevision: { id: "registered", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
} satisfies FrameRequest;
export const frameReviewExamples = [
  { ...exampleReview, positions: [{ targetSeconds: 0.5 }, { targetSeconds: 1.5 }] },
  { ...exampleReview, indexOnly: true, additionalMediaIds: ["video-2"] },
  exampleReview, { ...exampleReview, indexOnly: true }, { ...exampleReview, targetSeconds: 0.5 }]
  .map(frameReview => ({ projectId: "example", frameReview }));

type Evidence = VisualDiscovery & { limitations: string[] };
export interface ReviewHost {
  directory: string;
  sharing: "agent" | "local-review";
  discover(source: MediaSourceIdentity, options: { signal: AbortSignal; targetSeconds?: number; targetRange?: { start: number; end: number } }): Promise<Evidence>;
  identity?(): Promise<string>;
  now?: () => number;
}

/** Consume each visual observation at most once, in brief order. */
export function matchVisualActions<T>(actions: string[], candidates: T[], label: (item: T) => string | undefined) {
  const groups = new Map<string, T[]>();
  for (const candidate of candidates) {
    const key = label(candidate)?.trim().toLowerCase();
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  const shots: T[] = [];
  const missingActions: string[] = [];
  for (const action of actions) {
    const match = groups.get(action.trim().toLowerCase())?.shift();
    if (match === undefined) missingActions.push(action);
    else shots.push(match);
  }
  return { shots, missingActions };
}

export type ReviewTarget = {
  projectId: string;
  mediaId: string;
  expectedRevision: VisualRevision;
  targetSeconds?: number;
};
function observationFields(pageId: string, sourceDigest: string, frame: { id: string; start: number; end: number }) {
  return { pageId, sourceDigest, frameId: frame.id, start: frame.start, end: frame.end };
}

export const submissionGuide = "Every frameReview requires expectedRevision, mediaId and actions. Use observations for one batch from one source. " + batchSeekGuide + " Use single observation submissions from the start for cumulative plans across batches or multiple sources, then replan with the same scopeMediaIds. Copy observationFields and add kind and confidence (plus label for interpretations). For single observation move targetSeconds to frameReview. Read observationTrace as recommendations. Confirm timing only after checking the entire matching sourceMotion playback.";

// Keep each original request usable on its own. Never truncate a source list to fit a batch.
export function groupedReview<T extends { mediaId: string; compactReview?: ReturnType<typeof reviewRequest>["compactReview"] }>(
  rows: readonly T[],
) {
  const ready = rows.filter(row => row.compactReview);
  const first = ready[0]?.compactReview;
  if (!first || ready.length < 2) return {};
  const additional = frameReviewSchema.shape.additionalMediaIds.safeParse(ready.slice(1).map(row => row.mediaId));
  if (!additional.success) return {};
  const { projectId, frameReview } = first.arguments;
  return { compactReview: { tool: first.tool, arguments: { projectId,
    frameReview: { ...frameReview, additionalMediaIds: additional.data } } } };
}

export function reviewRequest(target: ReviewTarget, actions: string[], policy?: FrameRequest["policy"], scopeMediaIds?: string[]) {
  const { projectId, expectedRevision, mediaId } = target;
  const parsed = frameReviewSchema.shape.actions.safeParse(actions);
  if (!parsed.success) return { nextAction: "Specify up to 100 action labels of at most 120 characters each to request frame review." };
  const frameReview = { expectedRevision, mediaId, actions: parsed.data,
    ...(scopeMediaIds ? { scopeMediaIds } : {}), ...(policy ? { policy } : {}) };
  return {
    compactReview: { tool: "rough-cut.plan", arguments: { projectId, frameReview: { ...frameReview, indexOnly: true } } },
    review: { tool: "rough-cut.plan", arguments: { projectId, frameReview } },
  };
}

type VisualRevision = ReturnType<typeof projectSnapshotFromTimelineIr>["revision"];

async function openReview(projects: HeadlessProjectWorkflow, target: ReviewTarget, signal: AbortSignal) {
  signal.throwIfAborted();
  const { timeline } = await projects.open(target.projectId);
  if (!isDeepStrictEqual(timeline.revision, target.expectedRevision) || timeline.project.id !== target.projectId) {
    throw new Error("VISUAL_STALE: refresh expectedRevision with headless.project.inspect and request new evidence");
  }
  return { timeline, media: projectSnapshotFromTimelineIr(timeline).media };
}

async function verifyVideo({ timeline, media }: Awaited<ReturnType<typeof openReview>>, mediaId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resources = timeline.resources.filter(r => r.id === mediaId);
  const resource = resources[0];
  const source = media.find(item => item.mediaId === mediaId);
  if (resources.length !== 1 || resource?.sourceKind !== "local-file" || !source?.sourceDigest || !source.duration
    || source.mediaKind !== "video" || resource.metadata?.stillImage || !resource.metadata?.streams.some(s => s.kind === "video")) {
    throw new Error("VISUAL_UNAVAILABLE: invalid mediaId. Use the resource.id of a local video registered with headless.media.register in this project");
  }
  await verifyLocalMediaSource(source, signal);
  return source;
}

export async function registeredVideo(projects: HeadlessProjectWorkflow, target: ReviewTarget, signal: AbortSignal) {
  return verifyVideo(await openReview(projects, target, signal), target.mediaId, signal);
}

/** Private, bounded to this server and its discovery provider. Never cache approval or edits. */
export class FrameReviews {
  private readonly playback = new Map<string, { target: ReviewTarget; digest: string; expires: number;
    start: number; end: number; timebase: { value: string; timescale: string }; startPts: number; containerStartMicros: number }>();

  rememberPlayback(target: ReviewTarget, digest: string, timing: { timebase: { value: string; timescale: string };
    startPts: number; containerStartMicros: number; decoded: { start: number; end: number } }) {
    const id = randomUUID();
    const { timebase, startPts, containerStartMicros, decoded } = timing;
    const scale = Number(timebase.timescale) / Number(timebase.value);
    if (this.playback.size >= 128) this.playback.delete(this.playback.keys().next().value!);
    this.playback.set(id, { target, digest: digest.replace(/^sha256:/, ""), timebase, startPts, containerStartMicros,
      start: Math.round(decoded.start * scale), end: Math.round(decoded.end * scale), expires: (this.host.now?.() ?? Date.now()) + 900_000 });
    return id;
  }

  private readonly cache = new Map<string, { evidence: Evidence; expires: number; bytes: number }>();
  constructor(private readonly projects: HeadlessProjectWorkflow, private readonly host: ReviewHost) {}

  /** Measured signals stay outside the semantic index and approval flow. */
  async discovery(target: ReviewTarget, signal: AbortSignal) {
    try {
      const evidence = await this.evidence(target, signal);
      const { status, sourceDigest, coverage, limitations, metadata: { timebase } } = evidence;
      return { provider: "ffmpeg", status, sourceDigest, coverage, timebase, limitations,
        candidates: evidence.frames.length, sharing: this.host.sharing,
        nextAction: evidence.frames.length
          ? "Start with rough-cut.plan frameReview indexOnly=true (compactReview when provided). Request up to 12 indexed positions across sources using scopeMediaIds and per-position mediaId, inspect images and record unknown if unsure. " + submissionGuide
          : "Check the video stream and FFmpeg, then request a specific frameReview targetSeconds." };
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error ? error.message.split(":")[0] : "";
      if (!["DEPENDENCY_MISSING", "MEDIA_PROBE_FAILED", "VISUAL_TIMEOUT"].includes(code!)) throw error;
      return { provider: "ffmpeg", status: "unavailable", code, nextAction: "Check FFmpeg and ffprobe, then retry discovery." };
    }
  }

  async evidence(target: ReviewTarget, signal: AbortSignal) {
    const source = await registeredVideo(this.projects, target, signal);
    const provider = await this.host.identity?.();
    const key = JSON.stringify([target.projectId, target.expectedRevision, source, target.targetSeconds, provider]);
    const now = this.host.now?.() ?? Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expires > now) return cached.evidence;
    const evidence = await this.host.discover(source, { signal, targetSeconds: target.targetSeconds }).catch(error => {
      signal.throwIfAborted();
      if (error instanceof Error && (error.name === "TimeoutError"
        || (error.name === "AbortError" && error.cause instanceof Error && error.cause.name === "TimeoutError"))) {
        throw new Error("VISUAL_TIMEOUT: retry with a specific targetSeconds");
      }
      throw error;
    });
    signal.throwIfAborted();
    if (provider !== await this.host.identity?.() || !isDeepStrictEqual(source, await registeredVideo(this.projects, target, signal))
      || evidence.sourceDigest !== source.sourceDigest!.replace(/^sha256:/, "")) {
      throw new Error("VISUAL_STALE: source changed during discovery");
    }
    if (evidence.status !== "unavailable" && !evidence.limitations.some(item => item.includes("deadline"))) {
      const bytes = evidence.frames.reduce((size, frame) => size + frame.data.length, 0);
      this.cache.set(key, { evidence, expires: now + 900_000, bytes });
      while (this.cache.size > 100 || [...this.cache.values()].reduce((sum, item) => sum + item.bytes, 0) > 64 * 1024 * 1024) {
        this.cache.delete(this.cache.keys().next().value!);
      }
    }
    return evidence;
  }
  private readonly pageReceipts = new Map<string, Promise<string>>();
  private readonly pages = new Map<string, { key: string; offset: number; expires: number }>();
  private readonly proposals = new Map<string, { projectId: string; sequenceId: string; plan: RoughCutPlan; expires: number }>();
  private readonly reviewed = new Map<string, ReviewTarget[]>();
  private readonly scopedReviews = new Map<string, ReviewTarget[]>();
  private readonly pendingReviews = new Set<ReviewTarget>();

  private service(target: ReviewTarget, signal: AbortSignal, pinned?: Evidence) {
    const { directory, now } = this.host;
    return new VisualObservationService({
      directory, now, pageReceipts: this.pageReceipts, targetSeconds: target.targetSeconds,
      load: async () => ({ projectId: target.projectId, revision: target.expectedRevision,
        source: await registeredVideo(this.projects, target, signal), access: { kind: this.host.sharing, reviewerId: "framekit-mcp" } }),
      discover: async (_source, targetSeconds) => pinned ?? this.evidence({ ...target, targetSeconds }, signal),
    });
  }

  private indexId(target: ReviewTarget, provider: string | undefined, actions: string[], evidence: Evidence, compact: boolean) {
    return createHash("sha256").update(JSON.stringify([target, provider, actions, this.host.sharing, compact,
      evidence.sourceDigest, evidence.provider, evidence.metadata, evidence.coverage, evidence.intervals,
      evidence.frames.map(({ id, start, end }) => [id, start, end])])).digest("hex");
  }

  private continuation(key: string, offset: number, total: number, expires: number) {
    if (offset >= total) return;
    const now = this.host.now?.() ?? Date.now();
    for (const [cursor, page] of this.pages) {
      if (page.expires <= now) this.pages.delete(cursor);
      else if (page.key === key && page.offset === offset) return cursor;
    }
    const cursor = randomUUID();
    if (this.pages.size >= 512) this.pages.delete(this.pages.keys().next().value!);
    this.pages.set(cursor, { key, offset, expires });
    return cursor;
  }

  private async index(target: ReviewTarget, evidence: Evidence, key: string, offset: number, signal: AbortSignal, limit = 240, budget = 128 * 1024) {
    const source = await registeredVideo(this.projects, target, signal);
    const rows = evidence.frames.length ? validateVisualDiscovery(source, evidence) : [];
    const candidates = rows.slice(offset, offset + limit).map(({ frame, interval }) => {
      const { frameId: id, ...measurement } = interval;
      return { id, start: frame.start, end: frame.end, measurement };
    });
    const metadata = { indexId: key, mediaId: target.mediaId, sourceDigest: evidence.sourceDigest,
      ...evidence.metadata, provider: evidence.provider, coverage: evidence.coverage, status: evidence.status,
      limitations: evidence.limitations, offset, total: rows.length, candidates, sharing: this.host.sharing,
      nextAction: rows.length ? "Choose up to 12 distinct positions with candidateId and indexId or targetSeconds. Omit indexOnly, additionalMediaIds and cursor. Reuse this index for further batches. Inspect images. Follow nextCursor only for unseen candidates. Stop at the end. " + submissionGuide
        : "No frames available. Check FFmpeg and the registered video or try targetSeconds." };
    while (Buffer.byteLength(JSON.stringify(metadata)) + 64 > budget) {
      if (candidates.length <= 1) return undefined;
      candidates.pop();
    }
    return metadata;
  }

  private async multiIndex(target: ReviewTarget, ids: string[], actions: string[], provider: string | undefined,
    prior: { key: string; offset: number } | undefined, signal: AbortSignal) {
    const media = [target.mediaId, ...ids];
    if (new Set(media).size !== media.length) throw new Error("VISUAL_INVALID: use distinct media IDs");
    const entries = [];
    for (const mediaId of media) {
      const item = { ...target, mediaId };
      const evidence = await this.evidence(item, signal);
      entries.push({ item, evidence, id: this.indexId(item, provider, actions, evidence, true) });
    }
    const key = createHash("sha256").update(JSON.stringify(entries.map(entry => entry.id))).digest("hex");
    if (prior && prior.key !== key) throw new Error("VISUAL_STALE: source order or evidence changed. Restart indexOnly without cursor in the original media order.");
    // An empty source still occupies a slot so its limitations appear exactly once.
    const total = entries.reduce((sum, { evidence }) => sum + Math.max(1, evidence.frames.length), 0);
    let skip = prior?.offset ?? 0, consumed = 0, remaining = 240;
    const sources = [];
    const nextAction = "Use up to 12 positions across sources in one call. Copy mediaId, indexId and candidateId per position. Include scopeMediaIds, omit additionalMediaIds and indexOnly. Reuse the index for further batches.";
    for (const { item, evidence, id } of entries) {
      const slots = Math.max(1, evidence.frames.length);
      if (skip >= slots) { skip -= slots; continue; }
      const budget = 128 * 1024 - Buffer.byteLength(JSON.stringify({ sources, nextAction })) - 1;
      const page = await this.index(item, evidence, id, skip, signal, remaining, budget);
      if (!page) break;
      sources.push(page);
      consumed += Math.max(1, page.candidates.length);
      remaining -= page.candidates.length;
      if (!remaining || skip + page.candidates.length < page.total) break;
      skip = 0;
    }
    if (!sources.length) throw new Error("VISUAL_LIMIT: index exceeds metadata budget. Stop paging and use one targetSeconds seek.");
    if (provider !== await this.host.identity?.()) throw new Error("VISUAL_STALE: provider changed during index");
    signal.throwIfAborted();
    const nextCursor = this.continuation(key, (prior?.offset ?? 0) + consumed, total, (this.host.now?.() ?? Date.now()) + 900_000);
    return { metadata: { sources, nextCursor, nextAction }, images: [] };
  }

  private async retrieve(target: ReviewTarget, actions: string[], positions: NonNullable<FrameRequest["positions"]>, signal: AbortSignal, supportsImages = true) {
    const provider = await this.host.identity?.();
    // Opening a headless project already checks every registered file. Share only
    // this boundary snapshot, never the per-page receipt or final source checks.
    const initial = await openReview(this.projects, target, signal);
    const sources = new Map<string, MediaSourceIdentity>();
    for (const mediaId of new Set([target.mediaId, ...positions.map(item => positionMediaId(item, target.mediaId))])) {
      sources.set(mediaId, await verifyVideo(initial, mediaId, signal));
    }
    const sharing = this.host.sharing;
    const images: { type: "image"; data: string; mimeType: "image/png" }[] = [];
    const results = [];
    const indexes = new Map<string, Evidence>();
    const deadline = AbortSignal.timeout(30_000);
    const work = AbortSignal.any([signal, deadline]);
    let exhausted = false;
    let delivered = 0;
    for (const seek of positions) {
      signal.throwIfAborted();
      if (exhausted || deadline.aborted) {
        results.push({ seek, reason: "VISUAL_LIMIT", nextAction: "Not attempted. Stop this batch and narrow the selection." });
        continue;
      }
      const sourceTarget = { ...target, mediaId: positionMediaId(seek, target.mediaId) };
      const request = "targetSeconds" in seek ? { ...sourceTarget, targetSeconds: seek.targetSeconds } : sourceTarget;
      try {
        const cached = "candidateId" in seek ? indexes.get(request.mediaId) : undefined;
        const evidence = cached ?? await this.evidence(request, work);
        if ("candidateId" in seek) indexes.set(request.mediaId, evidence);
        exhausted = evidence.limitations.some(item => item.includes("deadline"));
        let offset = 0;
        if ("candidateId" in seek) {
          offset = evidence.intervals.findIndex(item => item.frameId === seek.candidateId);
          if (offset < 0 || seek.indexId !== this.indexId(sourceTarget, provider, actions, evidence, true)) {
            throw new Error("VISUAL_STALE: refresh the candidate index");
          }
        }
        if (!evidence.frames.length) {
          results.push({ seek, reason: "VISUAL_UNAVAILABLE", nextAction: "Check FFmpeg and register a supported video before retrying.", coverage: evidence.coverage, limitations: evidence.limitations });
          continue;
        }
        const page = await this.service(request, work, evidence).issuePage(offset, 1, !supportsImages);
        const { data, ...frame } = page.frames[0]!;
        const { timebase, startPts, containerStartMicros, pageId, expiresAt, coverage, status } = page;
        const resolvedSeconds = frame.start * Number(timebase.value) / Number(timebase.timescale);
        const imageIndex = data ? images.push({ type: "image", data, mimeType: frame.mimeType }) - 1 : undefined;
        results.push({ seek, ...frame, pageId, ...(sources.size > 1 ? { mediaId: request.mediaId } : {}),
          observationFields: { ...observationFields(pageId, page.sourceDigest, frame),
            ...("targetSeconds" in seek ? { targetSeconds: seek.targetSeconds } : {}) },
          reused: page.reused, expiresAt, imageIndex, resolvedSeconds, timebase, startPts,
          containerStartMicros, coverage, status, limitations: evidence.limitations });
        delivered++;
      } catch (error) {
        signal.throwIfAborted();
        const reason = deadline.aborted ? "VISUAL_TIMEOUT" : error instanceof Error && /^(INVALID_TARGET|VISUAL_TIMEOUT|VISUAL_UNAVAILABLE):/.exec(error.message)?.[1];
        if (!reason) throw error;
        exhausted = reason === "VISUAL_TIMEOUT";
        results.push({ seek, reason, nextAction: exhausted ? "Stop this batch. Select one indexed candidate."
          : reason === "INVALID_TARGET" ? "Choose a time within the video duration."
          : "Check FFmpeg and register a supported video before retrying." });
      }
    }
    const current = await openReview(this.projects, target, signal);
    for (const [mediaId, source] of sources) {
      if (!isDeepStrictEqual(source, await verifyVideo(current, mediaId, signal))) {
        throw new Error("VISUAL_STALE: review source changed");
      }
    }
    // A previous source or the revision can change while checking the remaining files.
    if (sources.size > 1 && !isDeepStrictEqual(current.timeline, (await this.projects.open(target.projectId)).timeline)) {
      throw new Error("VISUAL_STALE: project changed during mixed review");
    }
    if (sharing !== this.host.sharing || provider !== await this.host.identity?.()) {
      throw new Error("VISUAL_STALE: review context changed");
    }
    signal.throwIfAborted();
    const delivery = sharing === "local-review" ? "policy-denied" : supportsImages ? "mcp-images" : "vision-unsupported";
    return { metadata: { delivery, ...(sources.size === 1 ? { mediaId: target.mediaId, sourceDigest: sources.get(target.mediaId)!.sourceDigest!.replace(/^sha256:/, "") } : {}), sharing,
      status: delivered === positions.length ? "complete" : delivered ? "partial" : "unavailable", results,
      nextAction: !delivered ? "Stop. Follow each failed seek's nextAction before requesting more evidence."
        : (delivery === "mcp-images" ? "Inspect images by imageIndex. If unsupported, use supportsImages=false."
          : "Inspect localFile under visual-reviews in the state directory.")
        + " " + submissionGuide + " Copy exact frame bounds and original seek.targetSeconds when present. Skip failures and already reviewed frames." }, images };
  }

  async review(projectId: string, input: FrameRequest, signal: AbortSignal) {
    const { mediaId, expectedRevision, actions, targetSeconds, cursor, observation, replan } = input;
    const target = { projectId, mediaId, expectedRevision, targetSeconds };
    if (input.observations || input.batchId) {
      if (cursor || observation || input.positions || input.indexOnly || input.supportsImages !== undefined
        || targetSeconds !== undefined || Boolean(input.batchId) !== Boolean(replan) || (input.observations && replan)) {
        throw new Error("VISUAL_INVALID: submit observations alone or use batchId with replan");
      }
      const service = this.service(target, signal);
      const batchId = input.batchId ?? (await service.submitBatch(input.observations!)).batchId;
      const batch = await service.planBatch(batchId, actions, input.maxShots);
      return { metadata: await this.plan([target], input, signal, batch), images: [] };
    }
    if (input.maxShots !== undefined) throw new Error("VISUAL_INVALID: maxShots requires a batch");
    if ((input.positions || input.indexOnly) && (observation || replan || targetSeconds !== undefined || (input.positions && (cursor || input.indexOnly)))) {
      throw new Error("VISUAL_INVALID: choose indexOnly with optional cursor or positions alone");
    }
    if (!input.positions && input.supportsImages === false) throw new Error("VISUAL_INVALID: supportsImages requires positions");
    if (input.positions) return this.retrieve(target, actions, input.positions, signal, input.supportsImages);
    if ([cursor, observation, replan].filter(Boolean).length > 1) throw new Error("VISUAL_INVALID: choose page, submission or replan");
    const now = this.host.now?.() ?? Date.now();
    const prior = cursor ? this.pages.get(cursor) : undefined;
    if (cursor && (!prior || prior.expires <= now)) throw new Error("VISUAL_EXPIRED: omit cursor and restart the same request at the current revision");

    const scope = JSON.stringify([projectId, expectedRevision]);
    if (observation || replan) {
      const allowed = input.scopeMediaIds;
      const sourceKey = (id: string) => JSON.stringify([scope, id]);
      const history = this.reviewed.get(scope) ?? [];
      const targets = allowed ? history.filter(item => allowed.includes(item.mediaId)) : [...history];
      const include = (item: ReviewTarget) => {
        if (!targets.some(other => isDeepStrictEqual(other, item))) targets.push(item);
      };
      if (allowed) {
        for (const id of new Set(allowed)) {
          for (const item of this.scopedReviews.get(sourceKey(id)) ?? []) include(item);
        }
      }
      include(target);
      if (targets.length > 128) throw new Error("VISUAL_LIMIT: use a smaller review set");
      const cache = allowed ? this.scopedReviews : this.reviewed;
      const key = allowed ? sourceKey(mediaId) : scope;
      const enroll = () => {
        const current = cache.get(key) ?? [];
        if (current.some(item => isDeepStrictEqual(item, target))) return;
        if (!allowed && !cache.has(key) && cache.size >= 32) cache.delete(cache.keys().next().value!);
        cache.set(key, [...current, target]);
      };
      if (observation || !allowed) {
        // Reserve capacity before persistence, including concurrent submissions.
        // Scoped histories share a bounded seek budget without evicting a
        // different source merely because another media ID was requested.
        const pending = [...this.pendingReviews].filter(item => item.projectId === projectId
          && isDeepStrictEqual(item.expectedRevision, expectedRevision) && (!allowed || allowed.includes(item.mediaId)));
        const seeks = new Set([...targets, ...pending].map(item => JSON.stringify([item.mediaId, item.targetSeconds])));
        if (seeks.size > 128) throw new Error("VISUAL_LIMIT: use a smaller review set");
        if (allowed && !cache.get(key)?.some(item => isDeepStrictEqual(item, target))) {
          const count = [...cache.values()].reduce((sum, rows) => sum + rows.length, this.pendingReviews.size);
          if (count >= 32 * 128) throw new Error("VISUAL_LIMIT: scoped seek history full. Resume by batchId or use a new session.");
        }
        this.pendingReviews.add(target);
      }
      try {
        let saved: VisualObservation | undefined;
        if (observation) {
          try {
            saved = await this.service(target, signal).submit(observation);
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("VISUAL_STALE:")) {
              throw new Error("VISUAL_STALE: check the original page's targetSeconds, project revision and source. Request a fresh page if evidence changed.");
            }
            throw error;
          }
          // Submission is durable even if the following proposal fails.
          enroll();
        }
        const metadata = await this.plan(targets, input, signal, undefined, saved);
        signal.throwIfAborted();
        if (!allowed && !observation) enroll();
        return { metadata, images: [] };
      } finally {
        this.pendingReviews.delete(target);
      }
    }
    const provider = await this.host.identity?.();
    if (input.additionalMediaIds) {
      return this.multiIndex(target, input.additionalMediaIds, actions, provider, prior, signal);
    }
    const evidence = await this.evidence(target, signal);
    const key = this.indexId(target, provider, actions, evidence, !!input.indexOnly);
    if (prior && prior.key !== key) throw new Error("VISUAL_STALE: review parameters or evidence changed. Omit cursor and refresh the index or original seek.");
    if (input.indexOnly) {
      const metadata = await this.index(target, evidence, key, prior?.offset ?? 0, signal);
      if (!metadata) throw new Error("VISUAL_LIMIT: index exceeds metadata budget. Stop paging and use one targetSeconds seek.");
      if (provider !== await this.host.identity?.()) throw new Error("VISUAL_STALE: provider changed during index");
      signal.throwIfAborted();
      const nextCursor = this.continuation(key, metadata.offset + metadata.candidates.length, metadata.total,
        (this.host.now?.() ?? Date.now()) + 900_000);
      return { metadata: { ...metadata, nextCursor }, images: [] };
    }
    if (!evidence.frames.length) return { metadata: { status: "unavailable", total: 0, frames: [],
      coverage: evidence.coverage, limitations: evidence.limitations, missingActions: actions,
      nextAction: "Check the video stream and FFmpeg, then request a specific targetSeconds." }, images: [] };
    const offset = prior?.offset ?? 0;
    const page = await this.service(target, signal, evidence).issuePage(offset, 12);
    if (provider !== await this.host.identity?.()) throw new Error("VISUAL_STALE: provider changed during review");
    signal.throwIfAborted();
    const images = page.frames.flatMap(frame => frame.data ? [{ type: "image" as const, data: frame.data, mimeType: frame.mimeType }] : []);
    const next = offset + page.frames.length;
    const nextCursor = this.continuation(key, next, page.total, page.expiresAt);
    return { metadata: { ...page, offset, nextCursor, targetSeconds, limitations: evidence.limitations,
      frames: page.frames.map(({ data: _data, ...frame }) => ({ ...frame,
        observationFields: { ...observationFields(page.pageId, page.sourceDigest, frame), targetSeconds } })),
      nextAction: "For more images use positions: [{targetSeconds: 0.5}, {targetSeconds: 1.5}] with up to 12 distinct times per source. Choose unseen times within duration. Omit outer targetSeconds and cursor. "
        + (page.reused ? "Already issued. Use nextCursor only for unseen frames. Do not resubmit reviewed frames. " : "")
        + (images.length ? "Review these images in frame order. Copy exact frame bounds. Use indexOnly for broader discovery. " + submissionGuide
        : "Inspect localFile under the state directory's visual-reviews folder. Record unknown when unsure.")
        + (targetSeconds === undefined ? "" : " Repeat the original targetSeconds with observation or cursor. If stale, request a fresh page.") }, images };
  }

  private async plan(targets: ReviewTarget[], input: FrameRequest, signal: AbortSignal,
    batch?: Awaited<ReturnType<VisualObservationService["planBatch"]>>, saved?: VisualObservation) {
    const { actions, timing, policy } = input;
    const { projectId, expectedRevision: revision } = targets[0]!;
    const seen = new Map<string, string>();
    const redundant = new Set<VisualObservation>();
    const candidates: Awaited<ReturnType<VisualObservationService["plan"]>>["shots"] = [];
    const observations = batch?.observations ?? [];
    const seeks = new Map<VisualObservation, number | undefined>();
    let reviewRequired = false;
    for (const target of batch ? [] : targets) {
      const result = await this.service(target, signal).plan(actions);
      reviewRequired ||= result.reviewRequired;
      observations.push(...result.observations);
      for (const row of result.observations) seeks.set(row, target.targetSeconds);
      for (const shot of result.shots) {
        const key = JSON.stringify([target.mediaId, shot.observation.frameId]);
        const label = shot.observation.label.toLowerCase();
        if (!seen.has(key)) {
          candidates.push(shot);
          seen.set(key, label);
        } else if (seen.get(key) === label) redundant.add(shot.observation);
      }
    }
    const windows = (timing ?? []).map(({ playbackId, frameId }, i) => {
      const span = this.playback.get(playbackId);
      const matches = observations.filter(item => item.frameId === frameId);
      const row = matches.length === 1 ? matches[0] : undefined;
      if (!span || span.expires <= (this.host.now?.() ?? Date.now()) || !row || row.kind !== "interpretation" || !row.confidence
        || timing!.findIndex(item => item.frameId === frameId) !== i || !isDeepStrictEqual(span.target.expectedRevision, revision)
        || span.target.projectId !== projectId || span.target.mediaId !== row.mediaId || span.digest !== row.sourceDigest
        || !isDeepStrictEqual(span.timebase, row.timebase) || span.startPts !== row.startPts || span.containerStartMicros !== row.containerStartMicros
        || span.start > row.start || span.end < row.end) throw new Error("VISUAL_INVALID: review matching source playback again");
      return { frameId, start: span.start, end: span.end };
    });
    const selected = policy || timing ? selectObservedTakes(actions, batch?.takes ?? candidates, observations,
      { ...policy, maxShots: policy?.maxShots ?? input.maxShots ?? (batch ? 12 : 480) }, windows) : undefined;
    const { shots, missingActions } = selected ? { shots: selected.shots, missingActions: selected.report.omittedActions }
      : batch ?? matchVisualActions(actions, candidates, shot => shot.observation.label);
    if (batch && selected) {
      const handled = new Set<string>();
      for (const row of batch.decisions) {
        if (!["selected", "budget", "redundant", "excluded"].includes(row.decision) || handled.has(row.frameId)) continue;
        handled.add(row.frameId);
        const alternative = selected.report.alternatives.find(item => item.frameId === row.frameId);
        row.decision = shots.some(shot => shot.observation.frameId === row.frameId) ? "selected"
          : !alternative ? "excluded" : shots.some(shot => shot.observation.label.toLowerCase() === alternative.action.toLowerCase())
            || shots.length < selected.report.policy.maxShots! ? "redundant" : "budget";
        row.nextAction = observationActions[row.decision];
      }
    }
    const reviewedDurationSeconds = shots.reduce((sum, { range }) => sum + (range.end - range.start), 0);
    const warnings = windows.length ? ["Playback timing is reviewer-confirmed. Other interpretations cover single frames only. Preview separately before approval."] : ["Labels are interpretations of individual frames. Review timing and explicitly approve a separate preview before editing.",
      "Reviewed duration covers only the selected frames. Matching all actions does not establish the requested cut length."];
    if (selected?.report.durationMet === false) warnings.push(`Selected duration ${reviewedDurationSeconds.toFixed(3)}s vs requested ${policy?.targetSeconds}s. Review additional source timing.`);
    const { timeline } = await this.projects.open(projectId);
    signal.throwIfAborted();
    if (!isDeepStrictEqual(timeline.revision, revision)) throw new Error("VISUAL_STALE: project changed during planning");
    const recovery = "Review evidence changed. Request a fresh page for the same source and sampling target, then review and resubmit.";
    if (reviewRequired) warnings.push(recovery);
    const diagnostics = batch && { batchId: batch.batchId, mediaId: batch.mediaId,
      sourceDigest: batch.sourceDigest, decisions: batch.decisions };
    // A single submission plans against accumulated history. Only its issued
    // page and frame belong to this response. A replan can revisit all rows.
    const current = saved && observations.find(row => row.pageId === saved.pageId && row.frameId === saved.frameId);
    // A durable submission may outlive the sampling manifest. Report the
    // accepted write without reintroducing stale evidence into the plan.
    const reviewed = saved ? [current ?? saved] : observations;
    const decisions = batch?.decisions ?? reviewed.map(row => {
      const { pageId, frameId, mediaId, sourceDigest } = row;
      const id = "sha256:" + createHash("sha256").update(JSON.stringify([pageId, frameId])).digest("hex");
      let decision: ObservationDecision;
      if (saved && !current) decision = "stale";
      else if (row.kind === "unknown" || !row.confidence) decision = "insufficient_context";
      else if (shots.some(shot => shot.observation === row)) decision = "selected";
      else if (redundant.has(row)) decision = "redundant";
      else if (!candidates.some(shot => shot.observation === row)
        || (selected && !selected.report.alternatives.some(take => take.frameId === frameId && take.mediaId === mediaId))) {
        decision = "excluded";
      } else if (selected && shots.length >= selected.report.policy.maxShots!
        && missingActions.some(action => action.toLowerCase() === row.label.toLowerCase())) decision = "budget";
      else decision = "redundant";
      return { id, frameId, mediaId, sourceDigest, targetSeconds: saved ? input.targetSeconds : seeks.get(row), validation: "accepted",
        decision, nextAction: observationActions[decision], relatedCandidateIds: decision === "stale" ? [] : [frameId] };
    });
    // A rejected item may reuse a real frame ID. Only attach evidence after
    // validation, and keep the issued frame distinct from playback extensions.
    const interpreted = new Set<string>();
    const observationTrace = decisions.map(({ id, frameId, validation, decision }, index) => {
      const frame = batch ? observations.find(row => row.frameId === frameId) : reviewed[index];
      const bound = (validation === "accepted" || validation === "duplicate") && decision !== "stale" && frame;
      if (bound && bound.kind === "interpretation" && bound.confidence > 0) interpreted.add(id);
      const disposition = decision === "selected" ? "selected"
        : decision === "insufficient_context" || decision === "stale" ? "unresolved" : "rejected";
      const shot = decision === "selected" && bound ? shots.findIndex(item => item.observation === bound) : -1;
      return { id, origin: "planner", reason: decision, disposition,
        ...(shot >= 0 ? { shotOrder: shot + 1 } : {}),
        source: bound ? { status: "bound", mediaId: bound.mediaId, sourceDigest: bound.sourceDigest,
          frameId, start: bound.start, end: bound.end, timebase: bound.timebase } : { status: "missing" } };
    });
    const annotated = new Set<string>();
    const agentDecisions = input.agentDecisions?.map(choice => {
      const row = observationTrace.find(item => item.id === choice.id);
      if (!row || annotated.has(choice.id)) throw new Error("VISUAL_INVALID: use each current observationTrace id once");
      if (choice.disposition === "selected" && !interpreted.has(choice.id)) {
        throw new Error("VISUAL_INVALID: selection requires a current interpreted frame");
      }
      annotated.add(choice.id);
      return { ...choice, origin: "agent" };
    });
    const actionCoverage = selected?.report.actionCoverage ?? describeActionCoverage(actions,
      shots.map(({ observation }) => ({ ...observation, action: observation.label, uncertain: true })),
      (batch?.takes ?? candidates).map(({ observation }) => ({ action: observation.label })));
    const missing = actionCoverage.filter(row => row.status === "missing" || (row.status === "ambiguous" && !row.shotOrder))
      .map(row => row.action);
    // Suggested windows never extend a shot. Reserve time for missing actions
    // until the shot limit is reached and count only confirmed selections.
    const confirmed = new Set(windows.map(window => window.frameId));
    const timed = shots.filter(shot => confirmed.has(shot.observation.frameId));
    const remaining = shots.length - timed.length;
    const confirmedSeconds = timed.reduce((sum, { range }) => sum + (range.end - range.start), 0);
    const atLimit = shots.length === selected?.report.policy.maxShots;
    const reviewRadius = policy?.targetSeconds && remaining && (!missing.length || atLimit)
      ? Math.min(1, (policy.targetSeconds - confirmedSeconds) / (2 * remaining)) : 0.5;
    const surroundingReview = decisions.flatMap((item, index) => {
      if (item.decision !== "insufficient_context" && item.decision !== "selected") return [];
      if (item.decision === "selected" && confirmed.has(item.frameId)) return [];
      const frame = batch ? observations.find(row => row.frameId === item.frameId)! : reviewed[index]!;
      const tick = Number(frame.timebase.value) / Number(frame.timebase.timescale);
      const anchor = frame.start * tick;
      const { centerSeconds, radiusSeconds } = suggestMotionWindow(anchor, (frame.end - frame.start) * tick,
        item.targetSeconds ?? anchor, item.decision === "selected" && reviewRadius > 0 ? reviewRadius : 0.5);
      return [{ id: item.id, requires: "rough-cut.plan.sourceMotion", tool: "rough-cut.plan", arguments: { projectId, sourceMotion: {
        expectedRevision: revision, mediaId: frame.mediaId, centerSeconds, radiusSeconds,
      } } }];
    });
    const reviewPolicy = input.maxShots === undefined ? policy : { ...policy, maxShots: input.maxShots };
    const contextReview = missing.length ? { actions: missing,
      ...reviewRequest({ projectId, expectedRevision: revision, mediaId: input.mediaId }, actions, reviewPolicy,
        input.scopeMediaIds).compactReview } : undefined;
    const reviewProposal = shots.length ? randomUUID() : undefined;
    if (reviewProposal) {
      const plan: RoughCutPlan = { planner: { id: "framekit.rough-cut", version: 1 }, revision,
        query: { capabilities: ["visual"] }, warnings,
        ...(diagnostics ? { observationDiagnostics: diagnostics } : {}),
        shots: shots.map(({ observation: _observation, ...shot }, index) => ({ ...shot, order: index + 1 })) };
      if (this.proposals.size >= 32) this.proposals.delete(this.proposals.keys().next().value!);
      this.proposals.set(reviewProposal, { projectId, sequenceId: timeline.sequence.id, plan, expires: (this.host.now?.() ?? Date.now()) + 900_000 });
    }
    const timingReview = selected?.report.durationMet === false && remaining > 0 && (timing?.length ?? 0) + remaining <= 12 && (batch || input.scopeMediaIds)
      ? {
        requests: surroundingReview.flatMap(request => {
          const decision = decisions.find(row => row.id === request.id);
          return decision?.decision === "selected" ? [{ ...request, frameId: decision.frameId }] : [];
        }),
        tool: "rough-cut.plan",
        arguments: { projectId, frameReview: {
          mediaId: input.mediaId, expectedRevision: revision, actions, policy, maxShots: input.maxShots,
          ...(batch ? { batchId: batch.batchId } : { scopeMediaIds: input.scopeMediaIds }),
          replan: true, timing,
        } },
      } : undefined;
    const guidance = [];
    if (timingReview) {
      guidance.push("Before preview, run timingReview.requests and watch each full interval. Append only confirmed matches to timingReview.arguments.frameReview.timing as {frameId, playbackId, confirmed:true}. Retain prior confirmations and replay the arguments with rough-cut.plan.");
    }
    if (contextReview) guidance.push("Use contextReview to investigate missing or ambiguous actions. Report gaps and respect optional and excluded labels.");
    if (remaining) {
      const scope = batch ? "batchId" : "scopeMediaIds covering the reviewed sources";
      guidance.push("Stills do not establish pacing. Watch each matching sourceMotion interval in full. "
        + "Use surroundingReview where available. Replan with " + scope + " and timing only for confirmed intervals.");
    }
    if (selected?.report.durationMet === false) {
      guidance.push("Check reviewed duration against the target. Compare alternatives or review more footage without padding unsupported ranges.");
    }
    if (reviewProposal && !timingReview) {
      guidance.push("Check action order, pacing and brief fit. Preview reviewProposal with render parameters for separate approval.");
    } else if (!reviewProposal) {
      guidance.push("No confident matching frame. Review further pages, resample targetSeconds or change actions.");
    }
    return { ...selected?.report, actionCoverage, contextReview, revision, observations, missingActions, warnings, reviewedDurationSeconds, reviewProposal, timingReview,
      ...diagnostics, decisions, observationTrace, agentDecisions, surroundingReview,
      ...(saved ? { mediaId: saved.mediaId, sourceDigest: saved.sourceDigest } : {}),
      shots: shots.map(({ range, confidence, observation }) => ({ range, confidence, observation })),
      nextAction: reviewRequired ? recovery : guidance.join(" ") };
  }

  proposal(id: string) {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.expires <= (this.host.now?.() ?? Date.now())) throw new Error("VISUAL_EXPIRED: replan reviewed frames");
    const { projectId, sequenceId, plan } = proposal;
    return { projectId, sequenceId, plan };
  }
}
