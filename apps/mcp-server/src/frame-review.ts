import { createHash, randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { revisionValueSchema } from "./revision-schema.js";
import { isDeepStrictEqual } from "node:util";
import { VisualObservationService, verifyLocalMediaSource, type RoughCutPlan, type MediaSourceIdentity, type VisualDiscovery } from "@framekit/runtime";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

const bounds = { pageId: z.string().min(1), sourceDigest: z.string().min(1), frameId: z.string().min(1),
  start: z.number().int().nonnegative(), end: z.number().int().positive() };
const conflicts = [["cursor", "observation"], ["cursor", "replan"], ["observation", "replan"]] as const;
export const frameReviewSchema = z.object({
  expectedRevision: revisionValueSchema, mediaId: z.string().min(1),
  actions: z.array(z.string().trim().min(1).max(120)).min(1).max(100),
  cursor: z.uuid().optional().describe("Repeat the same request with nextCursor to continue the issued sampling within 15 minutes."),
  targetSeconds: z.number().finite().nonnegative().optional().describe("Seek in seconds relative to the first video frame. Repeat this exact value with cursor or observation, even when the decoded frame starts earlier."),
  observation: z.union([
    z.object({ ...bounds, kind: z.literal("interpretation"), label: z.string().trim().min(1).max(120), confidence: z.number().min(0).max(1) }).strict(),
    z.object({ ...bounds, kind: z.literal("unknown"), confidence: z.null() }).strict(),
  ]).optional().describe("Submit one issued frame with its exact half-open ticks, never the containing measurement interval."),
  replan: z.literal(true).optional().describe("Review submitted labels without issuing images or editing. Pass reviewProposal to headless.rough-cut.preview."),
}).strict().superRefine((input, context) => {
  for (const [first, second] of conflicts) {
    if (input[first] !== undefined && input[second] !== undefined) {
      context.addIssue({ code: "custom", path: [first], message: `omit ${second} or send it separately` });
    }
  }
}).meta({ not: { anyOf: conflicts.map(pair => ({ required: [...pair] })) } });
type FrameRequest = z.output<typeof frameReviewSchema>;

type Evidence = VisualDiscovery & { limitations: string[] };
export interface ReviewHost {
  directory: string;
  sharing: "agent" | "local-review";
  discover(source: MediaSourceIdentity, options: { signal: AbortSignal; targetSeconds?: number }): Promise<Evidence>;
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
type VisualRevision = ReturnType<typeof projectSnapshotFromTimelineIr>["revision"];

export async function registeredVideo(projects: HeadlessProjectWorkflow, target: ReviewTarget, signal: AbortSignal) {
  signal.throwIfAborted();
  const { timeline } = await projects.open(target.projectId);
  if (!isDeepStrictEqual(timeline.revision, target.expectedRevision) || timeline.project.id !== target.projectId) {
    throw new Error("VISUAL_STALE: inspect the project and review the current revision");
  }
  const resources = timeline.resources.filter(r => r.id === target.mediaId);
  const resource = resources[0];
  const source = projectSnapshotFromTimelineIr(timeline).media.find(item => item.mediaId === target.mediaId);
  if (resources.length !== 1 || resource?.sourceKind !== "local-file" || !source?.sourceDigest || !source.duration
    || source.mediaKind !== "video" || resource.metadata?.stillImage || !resource.metadata?.streams.some(s => s.kind === "video")) {
    throw new Error("VISUAL_UNAVAILABLE: register a local video with a measured video stream");
  }
  await verifyLocalMediaSource(source, signal);
  return source;
}

/** Private, bounded to this server and its discovery provider. Never cache approval or edits. */
export class FrameReviews {
  private readonly cache = new Map<string, { evidence: Evidence; expires: number; bytes: number }>();
  constructor(private readonly projects: HeadlessProjectWorkflow, private readonly host: ReviewHost) {}

  async evidence(target: ReviewTarget, signal: AbortSignal) {
    const source = await registeredVideo(this.projects, target, signal);
    const provider = await this.host.identity?.();
    const key = JSON.stringify([target.projectId, target.expectedRevision, source, target.targetSeconds, provider]);
    const now = this.host.now?.() ?? Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expires > now) return cached.evidence;
    const evidence = await this.host.discover(source, { signal, targetSeconds: target.targetSeconds }).catch(error => {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === "TimeoutError") {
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
  private readonly samplingTargets = new Map<string, number>();
  private readonly pages = new Map<string, { key: string; offset: number; expires: number }>();
  private readonly proposals = new Map<string, { projectId: string; sequenceId: string; plan: RoughCutPlan; expires: number }>();
  private readonly reviewed = new Map<string, ReviewTarget[]>();

  private service(target: ReviewTarget, signal: AbortSignal, pinned?: Evidence) {
    const { directory, now } = this.host;
    return new VisualObservationService({
      directory, now, targetSeconds: target.targetSeconds,
      load: async () => ({ projectId: target.projectId, revision: target.expectedRevision,
        source: await registeredVideo(this.projects, target, signal), access: { kind: this.host.sharing, reviewerId: "framekit-mcp" } }),
      discover: async () => pinned ?? this.evidence(target, signal),
    });
  }

  async review(projectId: string, input: FrameRequest, signal: AbortSignal) {
    const { mediaId, expectedRevision, actions, targetSeconds, cursor, observation, replan } = input;
    const target = { projectId, mediaId, expectedRevision, targetSeconds };
    if ([cursor, observation, replan].filter(Boolean).length > 1) throw new Error("VISUAL_INVALID: choose page, submission or replan");
    const now = this.host.now?.() ?? Date.now();
    const prior = cursor ? this.pages.get(cursor) : undefined;
    if (cursor && (!prior || prior.expires <= now)) throw new Error("VISUAL_EXPIRED: request a fresh first page");

    const scope = JSON.stringify([projectId, expectedRevision]);
    if (observation || replan) {
      const targets = [...(this.reviewed.get(scope) ?? [])];
      if (!targets.some(item => isDeepStrictEqual(item, target))) targets.push(target);
      if (targets.length > 128) throw new Error("VISUAL_LIMIT: use a smaller review set");
      if (observation) {
        const issued = this.samplingTargets.get(observation.pageId);
        if (issued !== undefined && issued !== targetSeconds) {
          throw new Error(`VISUAL_STALE: repeat frameReview.targetSeconds=${issued} with the original observation bounds.`);
        }
        try {
          await this.service(target, signal).submit(observation);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("VISUAL_STALE:")) {
            throw new Error("VISUAL_STALE: check the original page's targetSeconds, project revision and source. Request a fresh page if evidence changed.");
          }
          throw error;
        }
      }
      if (!this.reviewed.has(scope) && this.reviewed.size >= 32) this.reviewed.delete(this.reviewed.keys().next().value!);
      this.reviewed.set(scope, targets);
      return { metadata: await this.plan(targets, actions, signal), images: [] };
    }
    const provider = await this.host.identity?.();
    const evidence = await this.evidence(target, signal);
    const key = createHash("sha256").update(JSON.stringify([target, provider, actions, this.host.sharing, evidence.sourceDigest,
      evidence.provider, evidence.metadata, evidence.coverage, evidence.intervals])).digest("hex");
    if (prior && prior.key !== key) throw new Error("VISUAL_STALE: review parameters or evidence changed");
    if (!evidence.frames.length) return { metadata: { status: "unavailable", total: 0, frames: [],
      coverage: evidence.coverage, limitations: evidence.limitations, missingActions: actions,
      nextAction: "Check the video stream and FFmpeg, then request a specific targetSeconds." }, images: [] };
    const offset = prior?.offset ?? 0;
    const page = await this.service(target, signal, evidence).issuePage(offset, 12);
    if (provider !== await this.host.identity?.()) throw new Error("VISUAL_STALE: provider changed during review");
    signal.throwIfAborted();
    const images = page.frames.flatMap(frame => frame.data ? [{ type: "image" as const, data: frame.data, mimeType: frame.mimeType }] : []);
    const next = offset + page.frames.length;
    const nextCursor = next < page.total ? randomUUID() : undefined;
    if (nextCursor) {
      if (this.pages.size >= 512) this.pages.delete(this.pages.keys().next().value!);
      this.pages.set(nextCursor, { key, offset: next, expires: page.expiresAt });
    }
    if (targetSeconds !== undefined) {
      if (this.samplingTargets.size >= 512) this.samplingTargets.delete(this.samplingTargets.keys().next().value!);
      this.samplingTargets.set(page.pageId, targetSeconds);
    }
    return { metadata: { ...page, targetSeconds, offset, nextCursor, limitations: evidence.limitations,
      frames: page.frames.map(({ data: _data, ...frame }) => frame),
      nextAction: (images.length ? "Review these images in frame order or request targetSeconds. Submit exact frame bounds."
        : "Inspect localFile under the state directory's visual-reviews folder. Record unknown when unsure.")
        + (targetSeconds === undefined ? "" : " Repeat the original targetSeconds with observation or cursor. If stale, request a fresh page.") }, images };
  }

  private async plan(targets: ReviewTarget[], actions: string[], signal: AbortSignal) {
    const { projectId, expectedRevision: revision } = targets[0]!;
    const seen = new Set<string>();
    const candidates: Awaited<ReturnType<VisualObservationService["plan"]>>["shots"] = [];
    const observations = [];
    let reviewRequired = false;
    for (const target of targets) {
      const result = await this.service(target, signal).plan(actions);
      reviewRequired ||= result.reviewRequired;
      observations.push(...result.observations);
      for (const shot of result.shots) {
        const key = JSON.stringify([target.mediaId, shot.observation.frameId]);
        if (!seen.has(key)) candidates.push(shot);
        seen.add(key);
      }
    }
    const { shots, missingActions } = matchVisualActions(actions, candidates, shot => shot.observation.label);
    const reviewedDurationSeconds = shots.reduce((sum, { range }) => sum + (range.end - range.start), 0);
    const warnings = ["Labels are interpretations of individual frames. Review timing and explicitly approve a separate preview before editing.",
      "Reviewed duration covers only the selected frames. Matching all actions does not establish the requested cut length."];
    const { timeline } = await this.projects.open(projectId);
    signal.throwIfAborted();
    if (!isDeepStrictEqual(timeline.revision, revision)) throw new Error("VISUAL_STALE: project changed during planning");
    const recovery = "Review evidence changed. Request a fresh page for the same source and sampling target, then review and resubmit.";
    if (reviewRequired) warnings.push(recovery);
    const reviewProposal = shots.length ? randomUUID() : undefined;
    if (reviewProposal) {
      const plan: RoughCutPlan = { planner: { id: "framekit.rough-cut", version: 1 }, revision,
        query: { capabilities: ["visual"] }, warnings,
        shots: shots.map(({ observation: _observation, ...shot }, index) => ({ ...shot, order: index + 1 })) };
      if (this.proposals.size >= 32) this.proposals.delete(this.proposals.keys().next().value!);
      this.proposals.set(reviewProposal, { projectId, sequenceId: timeline.sequence.id, plan, expires: (this.host.now?.() ?? Date.now()) + 900_000 });
    }
    return { revision, observations, missingActions, warnings, reviewedDurationSeconds, reviewProposal,
      shots: shots.map(({ range, confidence, observation }) => ({ range, confidence, observation })),
      nextAction: reviewRequired ? recovery : reviewProposal ? "Preview reviewProposal with render parameters. No edit is approved."
        : "No confident matching frame. Review further pages, resample targetSeconds or change actions." };
  }

  proposal(id: string) {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.expires <= (this.host.now?.() ?? Date.now())) throw new Error("VISUAL_EXPIRED: replan reviewed frames");
    const { projectId, sequenceId, plan } = proposal;
    return { projectId, sequenceId, plan };
  }
}
