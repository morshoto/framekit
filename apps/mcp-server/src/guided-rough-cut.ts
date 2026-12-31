import { editorialPolicy, policyFrom, groupedReview, reviewRequest, frameReviewSchema, matchVisualActions, registeredVideo, type FrameReviews } from "./frame-review.js";
import { deliveryGuidance, matchesDeliveryLibrary, observedHandoff } from "./tools/delivery-guidance.js";
import { isDeepStrictEqual } from "node:util";
import { assertSourceMediaMatchesApproval, FINAL_CUT_PUBLISH_READBACK_CHECKS, isVerifiedPublishJob, type FinalCutProjectPublishJob } from "@framekit/final-cut";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import { revisionValueSchema } from "./revision-schema.js";
import { describeActionCoverage, planVisualReview, LocalMediaError, type AgentVideoRuntime } from "@framekit/runtime";
import type { HeadlessProjectWorkflow, HeadlessRoughCutPublishProof, HeadlessRoughCutRequest } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

const path = z.string().min(1).regex(/^\//, "Use an absolute local path");
export const guidedSchema = z.object({
  ...editorialPolicy.shape,
  brief: z.string().trim().min(1),
  actions: frameReviewSchema.shape.actions.optional(),
  name: z.string().trim().min(1),
  sources: z.union([
    z.array(path).min(1).max(100).describe("Authorized local video files or folders. Only direct video children are discovered."),
    z.object({
      projectId: z.string().min(1),
      expectedRevision: revisionValueSchema,
      queries: z.array(z.string().trim().min(1)).min(1).max(100).describe("One unique registered video per query, in order. Prefer exact media IDs."),
    }).strict(),
  ]),
  videoPath: path.describe("New MP4 path"),
  xmlPath: path.optional().describe("New editable FCPXML path. Omit for MP4 alone."),
  destination: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional().describe("Override the project and saved choice for this edit: mp4, mp4-fcpxml or final-cut."),
  projectDestination: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
  assistance: z.enum(["manual", "declined"]).optional().describe("Only manual requests a pre-dispatch linked XML package instead of automatic Final Cut handoff."),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  fps: z.number().int().positive().default(24),
  targetLibraryPath: path.optional().describe("Offer a separate native preview after local completion. Never authorizes dispatch."),
  eventName: z.string().trim().min(1).optional(),
}).strict();

async function discover(sources: string[]) {
  const files = new Set<string>();
  for (const source of sources) {
    const info = await lstat(source);
    if (info.isFile()) files.add(source);
    else if (info.isDirectory()) {
      const entries = await readdir(source, { withFileTypes: true });
      for (const name of entries.filter(entry => entry.isFile() && /\.(mov|mp4|m4v|mxf|webm|mkv)$/i.test(entry.name))
        .map(entry => entry.name).sort()) files.add(join(source, name));
    } else throw new Error("GUIDED_SOURCE_INVALID: authorize regular files or directories");
  }
  if (!files.size || files.size > 100) throw new Error("GUIDED_SOURCE_COUNT: select 1 to 100 videos");
  return files;
}

type IndexedSources = Exclude<z.output<typeof guidedSchema>["sources"], string[]>;

async function resolveIndexedSources(input: IndexedSources, projects: HeadlessProjectWorkflow, signal: AbortSignal) {
  const { projectId, expectedRevision, queries } = input;
  const selected = new Map<string, string>();
  const scope = "headless.media.search";
  for (const query of queries) {
    signal.throwIfAborted();
    let result;
    try {
      result = await projects.searchMedia(projectId, query);
    } catch (error) {
      if (!(error instanceof LocalMediaError) && !["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "")) throw error;
      return { discovery: { scope, projectId, expectedRevision, query },
        next: { action: "confirm-or-register", instruction: "Confirm access to this project and its registered files before retrying." } };
    }
    const { revision, media } = result;
    const discovery = { scope, projectId, revision, query };
    if (!isDeepStrictEqual(revision, expectedRevision)) {
      return { discovery, next: { action: "refresh-revision", instruction: "Inspect this project and confirm the selection at its current revision." } };
    }
    const matches = media.map(({ id, source, sourceDigest }) => ({ mediaId: id, source, sourceDigest }));
    const clarify = () => ({ discovery: { ...discovery, matches },
      next: { action: "confirm-or-register", instruction: "Confirm the authorized file or register it in this project and search again." } });
    if (matches.length > 1) {
      return { discovery: { ...discovery, matches }, next: { action: "choose-media-id", instruction: "Confirm one of these project media IDs and retry with that ID." } };
    }
    const resource = media[0];
    if (!resource || resource.sourceKind !== "local-file" || resource.mediaKind !== "video"
        || !resource.source || !isAbsolute(resource.source) || !resource.sourceDigest) return clarify();
    selected.set(resource.source, resource.sourceDigest);
  }
  return { selected, discovery: { scope, projectId, revision: expectedRevision, queries } };
}

export async function prepareGuidedCut(input: z.output<typeof guidedSchema>, projects: HeadlessProjectWorkflow,
  runtime: AgentVideoRuntime, signal: AbortSignal, frames?: FrameReviews) {
  const resolved = Array.isArray(input.sources)
    ? { files: await discover(input.sources) }
    : await resolveIndexedSources(input.sources, projects, signal);
  if ("next" in resolved && resolved.next) return { discovery: resolved.discovery, next: resolved.next };
  const files = "files" in resolved ? resolved.files : resolved.selected.keys();
  const projectId = randomUUID();
  const sequenceId = randomUUID();
  const rate = String(input.fps);
  signal.throwIfAborted();
  let project = await projects.create({
    schemaVersion: 1, project: { id: projectId, name: input.name }, resources: [],
    sequence: { id: sequenceId, name: input.name, durationTime: { value: "0", timescale: "1" },
      frameDuration: { value: "1", timescale: rate }, occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    revision: { id: randomUUID(), sequence: 0, timestamp: new Date().toISOString() },
  });
  for (const file of files) {
    signal.throwIfAborted();
    const registration = await projects.registerMedia(projectId, file, project.timeline.revision);
    if ("selected" in resolved && registration.resource.sourceDigest !== resolved.selected.get(file)) {
      throw new Error("MEDIA_CHANGED: confirm the registered project source and search again");
    }
    project = registration.project;
  }
  const snapshot = projectSnapshotFromTimelineIr(project.timeline);
  const actions = input.actions ?? [...new Set(input.brief.toLowerCase().split(/\s+/u))];
  const policy = policyFrom(input);
  const constrained = Object.values(policy).some(value => value !== undefined);
  const inputs = [];
  const analysis = [];
  const reviewable: string[] = [];
  for (const media of snapshot.media) {
    const target = { projectId, expectedRevision: snapshot.revision, mediaId: media.mediaId };
    const verify = async () => {
      if (!isDeepStrictEqual(media, await registeredVideo(projects, target, signal))) throw new Error("MEDIA_CHANGED: review the registered video again");
    };
    await verify();
    const result = await runtime.understandMediaInProject(media.mediaId, snapshot, verify);
    signal.throwIfAborted();
    const resource = project.timeline.resources.find(row => row.id === media.mediaId);
    if ((constrained || input.actions) && resource?.metadata) inputs.push({ understanding: result, metadata: resource.metadata });
    const visual = result.analysis.find(item => item.capability === "visual");
    const outcomes = result.analysis.map(({ capability, outcome }) => ({ capability, outcome }));
    if (frames && visual?.outcome === "unconfigured") {
      const discovery = await frames.discovery(target, signal);
      if (discovery.candidates) reviewable.push(media.mediaId);
      analysis.push({ mediaId: media.mediaId, outcomes, ...discovery,
        ...("code" in discovery ? {} : reviewRequest(target, actions, constrained ? policy : undefined)) });
    } else {
      analysis.push({ mediaId: media.mediaId, outcomes, provider: visual?.outcome === "unconfigured" ? "unconfigured" : "configured",
        status: visual?.outcome, coverage: visual?.provenance?.ranges });
    }
    await verify();
  }
  const ordered = input.actions && inputs.some(item => item.understanding.visual);
  const reviewed = constrained || ordered ? planVisualReview(inputs, snapshot.revision, actions, undefined, policy) : undefined;
  const plan = reviewed?.plan ?? await runtime.planRoughCutInProject({ query: input.actions?.join(" ") ?? input.brief, maxShots: 480 }, snapshot);
  signal.throwIfAborted();
  const verifiedContent = plan.shots.length > 0 && (!!reviewed || plan.shots.every(shot => shot.visualEvidence || shot.evidence));
  const missingActions = reviewed ? reviewed.missingActions : input.actions
    ? matchVisualActions(actions, plan.shots, shot => shot.visualEvidence?.label).missingActions
    : plan.candidateDiagnostics?.missingActions ?? [];
  const selection = reviewed ? { policy, actionCoverage: reviewed.actionCoverage, durationMet: reviewed.durationMet, reviewedDurationSeconds: reviewed.reviewedDurationSeconds,
    omittedActions: reviewed.omittedActions, excludedActions: reviewed.excludedActions, alternatives: reviewed.alternatives,
    rationale: reviewed.rationale } : {
    // Capture analyzed shots before any unverified whole-file fallback is added.
    actionCoverage: describeActionCoverage(actions, plan.shots.map((shot, index) => {
      const mediaId = shot.sourceIdentity?.mediaId;
      const sourceDigest = shot.sourceIdentity?.sourceDigest;
      const rate = project.timeline.resources.find(row => row.id === mediaId)?.metadata?.streams
        .find(stream => stream.kind === "video")?.frameRate;
      const action = shot.visualEvidence?.label?.trim();
      const reused = plan.shots.slice(0, index).some(previous => previous.sourceIdentity?.sourceDigest === sourceDigest
        && previous.visualEvidence?.label?.trim().toLowerCase() === action?.toLowerCase()
        && previous.range.start < shot.range.end && shot.range.start < previous.range.end);
      return { action, mediaId, sourceDigest,
        uncertain: reused || !sourceDigest || !shot.visualEvidence?.confidence || !rate
          || (shot.range.end - shot.range.start) * Number(rate.value) <= Number(rate.timescale) + 1e-8 };
    })),
  };
  const request: HeadlessRoughCutRequest = { projectId, sequenceId, plan,
    render: { outputPath: input.videoPath, format: "mp4", width: input.width, height: input.height,
      frameRate: { value: rate, timescale: "1" } },
    fcpxml: input.xmlPath ? { path: input.xmlPath, target: { provider: "final-cut", libraryUid: randomUUID(), eventUid: randomUUID(),
      projectUid: projectId, sequenceUid: sequenceId, ...(input.eventName ? { eventName: input.eventName } : {}) } } : undefined,
  };
  if (reviewed && !plan.shots.length) {
    const [mediaId, ...additionalMediaIds] = reviewable;
    const reviewIndex = mediaId && reviewable.length <= 12
      ? reviewRequest({ projectId, expectedRevision: snapshot.revision, mediaId }, actions, policy, reviewable).compactReview
      : undefined;
    return { pendingRequest: request, projectId, sequenceId, plan, ...groupedReview(analysis), analysis, verifiedContent, missingActions, ...selection,
      next: reviewIndex ? {
        tool: reviewIndex.tool,
        arguments: { projectId, frameReview: { ...reviewIndex.arguments.frameReview,
          ...(additionalMediaIds.length ? { additionalMediaIds } : {}) } },
        instruction: "Inspect positions per source without indexOnly or additionalMediaIds. Keep scopeMediaIds, actions and policy for individual observations and replan. Compare takes in brief order and report gaps.",
      } : { instruction: "No supported take. Review source timing or adjust the requested actions before preview." } };
  }
  if (!plan.shots.length) {
    plan.warnings.push("No analyzed match. Review whole clips ordered by filename cues, then source order. Content is unverified.");
    const cues = input.brief.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const rank = (name: string) => {
      const terms = basename(name, extname(name)).toLowerCase().split(/[^\p{L}\p{N}]+/u);
      const position = cues.findIndex(cue => terms.includes(cue));
      return position < 0 ? cues.length : position;
    };
    snapshot.media.sort((a, b) => rank(a.source) - rank(b.source));
    plan.shots = snapshot.media.map((media, index) => {
      if (media.mediaKind !== "video" || !media.duration || !media.sourceDigest) {
        throw new Error("GUIDED_SOURCE_INVALID: video duration and source proof required");
      }
      return { order: index + 1, sourceIdentity: media, range: { start: 0, end: media.duration },
        confidence: 0, matchedProperties: rank(media.source) < cues.length ? ["filename"] : [],
        rationale: rank(media.source) < cues.length ? "Unverified filename cue in brief" : "Unverified registered video in source order" };
    });
  }
  return { request, ...groupedReview(analysis), analysis, verifiedContent, missingActions, selection, ...("discovery" in resolved ? { discovery: resolved.discovery } : {}) };
}

type ProgressJob = Omit<FinalCutProjectPublishJob, "nextAction"> & {
  nextAction: FinalCutProjectPublishJob["nextAction"] | "inspect";
};

export function deliveryProgress(job: ProgressJob, proof?: HeadlessRoughCutPublishProof) {
  const opened = observedHandoff(job).open === "observed";
  const verified = job.state === "verified";
  // The opener can time out only after binding the new catalog entry. Acknowledgement alone is insufficient.
  const imported = job.delivery?.status === "dispatched" && job.handoff?.automaticOpening
    && job.error?.code === "FINAL_CUT_PUBLISH_OPEN_TIMEOUT"
    && matchesDeliveryLibrary(job, job.handoff.newLibrary?.path ?? job.targetLibraryPath);
  const lastVerifiedStage = verified ? "verified" : opened ? "project-opened" : imported ? "import-observed" : "mp4-fcpxml";
  const waiting = job.state === "awaiting-confirmation" || deliveryGuidance(job).nextAction === "confirm-verification";
  return {
    ...proof?.delivery, destination: "final-cut", mode: job.assisted ? "assisted" : "automatic", jobId: job.jobId,
    targetLibraryPath: job.targetLibraryPath, sourceTransactionId: job.sourceTransactionId,
    projectId: proof?.projectId, sequenceId: proof?.sequenceId, revision: proof?.canonicalRevision,
    planDigest: proof?.planDigest, executionId: proof?.executionId, lastVerifiedStage, nativeVerified: verified,
    state: verified ? "complete" : waiting ? "waiting-for-input" : "blocked",
    outputs: { ...(proof?.renderArtifact ? { mp4: { path: proof.renderArtifact.path, digest: proof.renderArtifact.digest, renderId: proof.renderId } } : {}),
      fcpxml: { path: job.sourcePath, digest: job.artifactDigest } },
  };
}

/** Keep the publisher's job authoritative. Never infer delivery from a dispatch. */
export function publishProgress(job: ProgressJob, expectedJobId: string, proof?: HeadlessRoughCutPublishProof) {
  if (job.jobId && job.jobId !== expectedJobId) throw new Error("FINAL_CUT_PUBLISH_PROOF_INVALID: job identity mismatch. Do not redispatch.");
  const guidance = deliveryGuidance(job);
  if (guidance.nextAction === "inspect" && (job.nextAction === "retry" || job.nextAction === "confirm-verification"
    || job.state === "verification-pending")) {
    job = { ...job, nextAction: "inspect", retryable: false };
  }
  if (job.state === "awaiting-user" && job.assistance && guidance.nextAction === "confirm-verification") {
    return { ...job, nativeVerified: false,
      ...(job.sourceTransactionId?.startsWith("headless-rough-cut:") ? { deliveryProgress: deliveryProgress(job, proof) } : {}),
      handoffEvidence: { import: "dispatched", open: "unverified", readback: "unverified" },
      progress: "Awaiting user selection in the existing Save panel.",
      next: { tool: "artifact.publish.execute", arguments: { jobId: job.jobId },
        instruction: "Choose Save only if the existing panel still matches the reviewed destination. Stop on changes or cancellation. Never reopen the XML. After separate approval for opening and headed readback, add confirm=true, confirmVerification=true and confirmAssistedSave=true to open and verify this same job." } };
  }
  if (!job.sourceTransactionId?.startsWith("headless-rough-cut:")) return job;
  const result = job.result;
  const readback = result?.semanticReadback;
  const target = job.createdTarget;
  const nativeVerified = job.state === "verified";
  const observed = job.observedTarget;
  const targetKeys = ["libraryId", "libraryPath", "eventId", "projectId", "sequenceId"] as const;
  if (job.jobId !== expectedJobId || (nativeVerified && (
    !result?.verified || !result.sourceMediaIntegrity?.unchanged
    || !target?.projectId?.trim() || !target.sequenceId?.trim()
    || (proof
      ? !matchesDeliveryLibrary(job, target.libraryPath) || !isVerifiedPublishJob(job, expectedJobId) || !target.libraryId?.trim() || !target.eventId?.trim()
      : target.libraryPath && !matchesDeliveryLibrary(job, target.libraryPath))
    || !isDeepStrictEqual(result.sourceTarget, job.sourceTarget)
    || (proof && !proof.sourceMediaDigests.length)
    || !isDeepStrictEqual(job.createdTarget, result.createdTarget)
    || (observed !== undefined && targetKeys.some(key => observed[key] !== job.createdTarget?.[key]))
    || result.sourceTransactionId !== job.sourceTransactionId || result.sourcePath !== job.sourcePath
    || result.targetLibraryPath !== job.targetLibraryPath
    || !readback?.verified || !/^[a-f0-9]{64}$/.test(readback.expectedDigest)
    || readback.expectedDigest !== readback.observedDigest
    || !FINAL_CUT_PUBLISH_READBACK_CHECKS.every(check => readback.checked?.includes(check))
  ))) throw new Error("FINAL_CUT_PUBLISH_PROOF_INVALID: job or native readback does not match. Do not redispatch.");
  if (nativeVerified && proof) {
    assertSourceMediaMatchesApproval(result!.sourceMediaIntegrity.digests, proof.sourceMediaDigests);
  }
  const evidence = deliveryProgress(job, proof);
  const handoffEvidence = observedHandoff(job);
  if (job.nextAction === "inspect" && !nativeVerified) {
    return { ...job, handoffEvidence, deliveryProgress: evidence, nativeVerified, progress: "Native delivery unverified. Recovery inspection required.",
      next: { tool: "editor.native.recovery.evidence.inspect", arguments: {},
        instruction: "Retain the reservation. Do not retry import or request headed readback." } };
  }
  const args = { jobId: job.jobId };
  if (!nativeVerified && job.delivery && job.handoff?.automaticOpening && !job.observedTarget) {
    return { ...job, handoffEvidence, deliveryProgress: evidence, nativeVerified, progress: "Waiting for the reviewed timeline. Do not repeat import.",
      next: { tool: "artifact.publish.status", arguments: args,
        instruction: "Inspect this job and the same import dialog only. Do not import again or switch routes." } };
  }
  if (job.state === "awaiting-final-cut" && job.nextAction === "retry") {
    return { ...job, handoffEvidence, deliveryProgress: evidence, nativeVerified, progress: "Native handoff blocked before dispatch.",
      next: { tool: "artifact.publish.execute", arguments: args,
        instruction: "Resolve the reported prerequisite and ensure Final Cut Pro is ready. Only after fresh explicit approval retry this same job with confirm=true." } };
  }
  if (job.state === "verification-pending" && !job.delivery && !job.observedTarget && !job.reconciliation
    && job.handoff?.automaticOpening) {
    return { ...job, handoffEvidence, deliveryProgress: evidence, nativeVerified, progress: "Dispatch uncertain. Do not repeat import.",
      next: { tool: "artifact.publish.status", arguments: args } };
  }
  const next = job.state === "awaiting-confirmation" && job.nextAction === "confirm"
    ? { tool: "artifact.publish.execute", arguments: args, instruction: "Only after explicit approval of this native handoff add confirm=true." }
    : job.state === "verification-pending" && job.nextAction === "confirm-verification"
      ? { tool: "artifact.publish.execute", arguments: args, instruction: "Only after separate headed readback approval add confirm=true and confirmVerification=true. Never redispatch." }
      : nativeVerified || job.state === "failed" ? null : { tool: "artifact.publish.status", arguments: args };
  return { ...job, handoffEvidence, deliveryProgress: evidence, nativeVerified, progress: nativeVerified ? "Native readback matched." : `Native delivery unverified (${job.state}).`, next };
}
