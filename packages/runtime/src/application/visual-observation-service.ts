import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MediaSourceIdentity } from "../domain/media.js";
import {
  parseVisualObservation, validateVisualDiscovery,
  type VisualDiscovery, type VisualObservation, type VisualObservationInput, type VisualObservationTarget,
} from "../domain/visual-observations.js";
import { planObservedActions } from "../planning/observed-actions.js";
import { verifyLocalMediaSource } from "./local-media.js";
import { observationDigest, VisualObservationStore } from "./visual-observation-store.js";

export interface VisualObservationOptions {
  directory: string;
  /** Reopen the registered target and its sharing policy. Never use a client-supplied page as authority. */
  load(): Promise<VisualObservationTarget>;
  discover(source: MediaSourceIdentity, targetSeconds?: number): Promise<VisualDiscovery>;
  /** Separate deliberate resampling from replacement of the same review. */
  targetSeconds?: number;
  now?: () => number;
}

const stale = () => new Error("VISUAL_STALE: request a new review page");
const ttl = 15 * 60_000;

function binding(target: VisualObservationTarget, discovery: VisualDiscovery) {
  const { projectId, revision, source, access } = target;
  const { provider, sourceDigest, metadata: { timebase, containerStartMicros, startPts, durationTicks } } = discovery;
  const { id, sequence, timestamp } = revision;
  const { backend, version, policy, maxFrames } = provider;
  return { schemaVersion: 1, projectId, revision: { id, sequence, timestamp }, mediaId: source.mediaId, sourceDigest,
    origin: { kind: access!.kind, reviewerId: access!.reviewerId }, provider: { backend, version, policy, maxFrames },
    timebase: { value: timebase.value, timescale: timebase.timescale }, containerStartMicros, startPts, durationTicks };
}

type Session = Awaited<ReturnType<typeof inspect>>;
async function inspect(options: VisualObservationOptions) {
  const target = structuredClone(await options.load());
  const { source, revision, access } = target;
  if (!access || !["agent", "local-review"].includes(access.kind)
    || typeof access.reviewerId !== "string" || !/^[\w.-]{1,100}$/.test(access.reviewerId)) {
    throw new Error("VISUAL_ACCESS: authorize image sharing or choose local review");
  }
  if (!target.projectId?.trim() || !source?.mediaId?.trim() || source.mediaKind !== "video"
    || !revision?.id?.trim() || !Number.isSafeInteger(revision.sequence) || revision.sequence < 0
    || !Number.isFinite(Date.parse(revision.timestamp))) throw stale();
  const discovery = structuredClone(await options.discover(structuredClone(source), options.targetSeconds));
  const frames = validateVisualDiscovery(source, discovery);
  const current = binding(target, discovery);
  const { origin, ...evidence } = current;
  const coverage = { frames: discovery.coverage.frames, ranges: discovery.coverage.ranges.map(({ start, end }) => ({ start, end })) };
  // Reviewer identity authorizes a page, but must never create another slot for the same evidence.
  const sampling = observationDigest([evidence, discovery.status, coverage, frames.map(item => item.interval)]);
  const manifest = observationDigest(options.targetSeconds === undefined ? [sampling, origin]
    : [sampling, origin, options.targetSeconds]);
  const recheck = async () => {
    await verifyLocalMediaSource(source);
    if (!isDeepStrictEqual(target, await options.load())) throw stale();
  };
  // This lookup can only signal a lost review. Only the exact sampling slot can supply a label.
  const reviewKey = (action?: string) => observationDigest(["review-history", current.projectId, current.revision,
    current.mediaId, current.sourceDigest, origin, options.targetSeconds, action?.trim().toLowerCase()]);
  return { current, source, frames, manifest, coverage, discovery, recheck, reviewKey,
    slot: (frameId: string) => observationDigest(["observation", sampling, frameId]) };
}

export const observationActions = {
  selected: "Review the exact frame before preview. Inspect surrounding motion before extending it.",
  redundant: "Use a distinct frame or request another take.",
  excluded: "Check the requested action labels.",
  budget: "Review the shot limit or reprioritize the requested actions.",
  insufficient_context: "Review surrounding source motion before interpreting this frame.",
  contradiction: "Resolve the conflicting interpretation against the original review.",
  wrong_media: "Use the mediaId that issued this page.",
  seek_mismatch: "Repeat the original targetSeconds, not the resolved frame time.",
  stale: "Request fresh evidence for the original media and seek.",
  invalid: "Copy the exact issued frame identity and half-open ticks.",
} as const;
type ObservationDecision = keyof typeof observationActions;
type BatchObservation = VisualObservationInput & { mediaId?: string; targetSeconds?: number };
interface BatchItem {
  id: string; frameId: string; targetSeconds?: number;
  validation: "accepted" | "duplicate" | "wrong_media" | "seek_mismatch" | "contradiction" | "invalid" | "stale";
}
interface BatchReceipt {
  batchId: string; scope: string; mediaId: string; revision: VisualObservationTarget["revision"]; items: BatchItem[];
}

interface IssuedPage {
  targetSeconds?: number;
  manifest: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  frameIds: string[];
}

/** One trusted target per service. No upload, timeline writer, preview token or approval port. */
export class VisualObservationService {
  private readonly store: VisualObservationStore;
  private readonly now: () => number;

  constructor(private readonly options: VisualObservationOptions) {
    this.store = new VisualObservationStore(options.directory);
    this.now = options.now ?? Date.now;
  }

  async issuePage(offset = 0, limit = 12, localOnly = false) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 12) {
      throw new Error("VISUAL_INVALID: invalid page bounds");
    }
    const session = await inspect(this.options);
    const { current, manifest, discovery } = session;
    const selected = session.frames.slice(offset, offset + limit);
    if (!selected.length) throw new Error("VISUAL_INVALID: empty page");
    const issuedAt = this.now();
    const page: IssuedPage = { manifest, targetSeconds: this.options.targetSeconds, nonce: randomUUID(), issuedAt, expiresAt: issuedAt + ttl,
      frameIds: selected.map(({ frame }) => frame.id) };
    const pageId = observationDigest(page);
    if (!await this.store.publish(pageId, page, session.recheck)) throw stale();
    const frames = await Promise.all(selected.map(async ({ frame, interval }) => ({
      id: frame.id, start: frame.start, end: frame.end, mimeType: frame.mimeType, measurement: interval,
      ...(current.origin.kind === "agent" && !localOnly ? { data: frame.data, localFile: undefined }
        : { localFile: await this.store.localImage(frame.data), data: undefined }),
    })));
    if (localOnly || current.origin.kind === "local-review") await session.recheck();
    return { ...current, pageId, expiresAt: page.expiresAt, frames,
      total: session.frames.length, status: discovery.status, coverage: session.coverage };
  }

  private async bind(session: Session, input: VisualObservationInput, fresh: boolean, issuedPage?: IssuedPage) {
    const page = issuedPage ?? await this.store.read(input.pageId) as IssuedPage | undefined;
    if (!page || observationDigest(page) !== input.pageId || page.manifest !== session.manifest
      || !page.frameIds.includes(input.frameId) || input.sourceDigest !== session.current.sourceDigest) throw stale();
    const issued = session.frames.find(item => item.frame.id === input.frameId);
    if (!issued || issued.frame.start !== input.start || issued.frame.end !== input.end) {
      throw new Error("VISUAL_INVALID: use the exact bounds of the issued frame");
    }
    const checkExpiry = () => {
      const now = this.now();
      if (!Number.isSafeInteger(now) || now < page.issuedAt || now >= page.expiresAt) throw stale();
    };
    if (fresh) checkExpiry();
    const observation: VisualObservation = { ...session.current, ...input, measurement: issued.interval };
    return { observation, checkExpiry };
  }

  async submit(value: unknown): Promise<VisualObservation> {
    const input = parseVisualObservation(value);
    const session = await inspect(this.options);
    const { observation, checkExpiry } = await this.bind(session, input, true);
    const slot = session.slot(input.frameId);
    const added = await this.store.publish(slot, input, async () => {
      await session.recheck();
      checkExpiry();
    });
    if (!added) {
      const prior = parseVisualObservation(await this.store.read(slot));
      if (isDeepStrictEqual({ ...prior, pageId: input.pageId }, input)) throw new Error("VISUAL_DUPLICATE: frame already reviewed");
      throw new Error("VISUAL_CONFLICT: incompatible review for this frame");
    }
    if (input.kind === "interpretation" && input.confidence > 0) {
      // Index only the committed result. These digest-only markers cannot authorize
      // a submission, so avoid reopening and hashing the entire video twice more.
      for (const action of [input.label, undefined]) {
        await this.store.publish(session.reviewKey(action), session.manifest, async () => {});
      }
    }
    return observation;
  }

  private async batchContext() {
    const target = structuredClone(await this.options.load());
    if (!target.access) throw new Error("VISUAL_ACCESS: review access required");
    await verifyLocalMediaSource(target.source);
    const { projectId, revision: { id, sequence, timestamp }, source, access } = target;
    const scope = observationDigest(["batch-v1", projectId, id, sequence, timestamp, source.mediaId,
      source.sourceDigest, access.kind, access.reviewerId]);
    const recheck = async () => {
      await verifyLocalMediaSource(source);
      if (!isDeepStrictEqual(target, await this.options.load())) throw stale();
    };
    return { scope, target, recheck };
  }

  /** Immutable receipts describe validation only. Planning must still reopen the issued evidence. */
  async submitBatch(values: readonly BatchObservation[]) {
    if (!values.length || values.length > 12) throw new Error("VISUAL_LIMIT: submit 1–12 observations");
    const { scope, target, recheck } = await this.batchContext();
    const batchId = observationDigest([scope, values]);
    const existing = await this.store.read(batchId) as BatchReceipt | undefined;
    if (existing) {
      await recheck();
      if (existing.scope !== scope) throw stale();
      return existing;
    }
    const items: BatchItem[] = [];
    for (const [index, value] of values.entries()) {
      const { targetSeconds, mediaId, ...input } = value;
      const item = { id: observationDigest([batchId, index]), frameId: input.frameId,
        ...(targetSeconds === undefined ? {} : { targetSeconds }) };
      let validation: BatchItem["validation"];
      try {
        parseVisualObservation(input);
        const page = await this.store.read(input.pageId) as IssuedPage | undefined;
        if (mediaId !== undefined && mediaId !== target.source.mediaId) validation = "wrong_media";
        else if (!page || observationDigest(page) !== input.pageId) validation = "stale";
        else if (page.targetSeconds !== targetSeconds) validation = "seek_mismatch";
        else {
          await new VisualObservationService({ ...this.options, targetSeconds }).submit(input);
          validation = "accepted";
        }
      } catch (error) {
        const code = error instanceof Error ? error.message.split(":")[0] : "";
        if (code === "VISUAL_DUPLICATE") validation = "duplicate";
        else if (code === "VISUAL_CONFLICT") validation = "contradiction";
        else if (code === "VISUAL_INVALID") validation = "invalid";
        else if (code === "VISUAL_STALE") validation = "stale";
        else throw error;
      }
      items.push({ ...item, validation });
    }
    const receipt = { scope, batchId, revision: target.revision, mediaId: target.source.mediaId, items };
    if (await this.store.publish(batchId, receipt, recheck)) return receipt;
    // A concurrent retry may have observed duplicates. Return the winning receipt to both callers.
    return (await this.store.read(batchId)) as BatchReceipt;
  }

  async planBatch(batchId: string, actions: readonly string[], maxShots = 12) {
    if (!Number.isInteger(maxShots) || maxShots < 1 || maxShots > 12) throw new Error("VISUAL_LIMIT: invalid shot budget");
    const { scope, target, recheck } = await this.batchContext();
    const receipt = await this.store.read(batchId) as BatchReceipt | undefined;
    if (!receipt || receipt.scope !== scope || receipt.batchId !== batchId) throw stale();
    const sessions = new Map<number | undefined, Awaited<ReturnType<VisualObservationService["plan"]>>>();
    for (const { validation, targetSeconds } of receipt.items) {
      if (validation !== "accepted" && validation !== "duplicate" || sessions.has(targetSeconds)) continue;
      const service = new VisualObservationService({ ...this.options, targetSeconds });
      sessions.set(targetSeconds, await service.plan([]));
    }
    const observations: VisualObservation[] = [];
    const decisions = receipt.items.map(item => {
      const { frameId, validation, targetSeconds } = item;
      const observation = sessions.get(targetSeconds)?.observations.find(row => row.frameId === frameId);
      const decision = (reason: ObservationDecision, candidate = false) => ({
        ...item, decision: reason, nextAction: observationActions[reason],
        relatedCandidateIds: candidate ? [frameId] : [],
      });
      if (validation !== "accepted" && validation !== "duplicate") return decision(validation, validation === "contradiction");
      if (!observation) return decision("stale");
      if (observations.some(row => row.frameId === frameId)) return decision("redundant", true);
      observations.push(observation);
      if (observation.kind === "unknown" || !observation.confidence) return decision("insufficient_context", true);
      if (!actions.some(action => action.trim().toLowerCase() === observation.label.toLowerCase())) return decision("excluded", true);
      return decision("redundant", true);
    });
    const candidates = planObservedActions(target.source, target.revision, observations, actions).shots;
    const shots: typeof candidates = [];
    const missingActions: string[] = [];
    for (const action of actions) {
      const index = candidates.findIndex(shot => shot.observation.label.toLowerCase() === action.trim().toLowerCase());
      if (index < 0) { missingActions.push(action); continue; }
      const shot = candidates.splice(index, 1)[0]!;
      const row = decisions.find(item => item.frameId === shot.observation.frameId && item.decision === "redundant")!;
      row.decision = shots.length >= maxShots ? "budget" : "selected";
      row.nextAction = observationActions[row.decision];
      if (row.decision === "selected") shots.push(shot);
      else missingActions.push(action);
    }
    await recheck();
    return { batchId, revision: target.revision, decisions, shots, observations, missingActions };
  }

  /** Host only. The editor needs local source paths. Use planForReview at the sharing boundary. */
  async plan(actions: readonly string[]) {
    const session = await inspect(this.options);
    const observations: VisualObservation[] = [];
    for (const { frame } of session.frames) {
      const raw = await this.store.read(session.slot(frame.id));
      if (raw === undefined) continue;
      const input = parseVisualObservation(raw);
      if (input.frameId !== frame.id) throw stale();
      const page = await this.store.read(input.pageId) as IssuedPage | undefined;
      if (!page || observationDigest(page) !== input.pageId) throw stale();
      if (page.manifest !== session.manifest) continue;
      // Expiry limits submissions. Accepted interpretations remain tied to the same current evidence.
      observations.push((await this.bind(session, input, false, page)).observation);
    }
    const plan = planObservedActions(session.source, session.current.revision, observations, actions);
    const missing = actions.length ? new Set(plan.missingActions) : plan.shots.length ? [] : [undefined];
    let reviewRequired = false;
    for (const action of missing) {
      const previous = await this.store.read(session.reviewKey(action));
      if (previous && previous !== session.manifest) {
        reviewRequired = true;
        plan.warnings.push("Review evidence changed. Request a fresh page and review the new frames before resubmitting.");
        break;
      }
    }
    await session.recheck();
    return { ...plan, reviewRequired };
  }

  /** Allowlist fields for review. Do not forward editor source identities or analysis paths. */
  async planForReview(actions: readonly string[]) {
    const { revision, observations, missingActions, shots, warnings, reviewRequired } = await this.plan(actions);
    return { revision, observations, missingActions, warnings, reviewRequired,
      shots: shots.map(({ range, confidence, observation }) => ({ range, confidence, observation })) };
  }
}
