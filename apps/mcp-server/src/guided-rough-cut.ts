import { deliveryGuidance } from "./tools/delivery-guidance.js";
import { isDeepStrictEqual } from "node:util";
import { FINAL_CUT_PUBLISH_READBACK_CHECKS, type FinalCutProjectPublishJob } from "@framekit/final-cut";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import type { AgentVideoRuntime } from "@framekit/runtime";
import type { HeadlessProjectWorkflow, HeadlessRoughCutRequest } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

const path = z.string().min(1).refine(isAbsolute, "Use an absolute local path");
export const guidedSchema = z.object({
  brief: z.string().trim().min(1),
  name: z.string().trim().min(1),
  sources: z.array(path).min(1).max(100).describe("Authorized local video files or folders. Only direct video children are discovered."),
  videoPath: path.describe("New MP4 path"),
  xmlPath: path.describe("New editable FCPXML path"),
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

export async function prepareGuidedCut(input: z.output<typeof guidedSchema>, projects: HeadlessProjectWorkflow,
  runtime: AgentVideoRuntime, signal: AbortSignal): Promise<HeadlessRoughCutRequest> {
  const files = await discover(input.sources);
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
    project = (await projects.registerMedia(projectId, file, project.timeline.revision)).project;
  }
  const snapshot = projectSnapshotFromTimelineIr(project.timeline);
  const plan = await runtime.planRoughCutInProject({ query: input.brief }, snapshot);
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
        rationale: rank(media.source) < cues.length ? "Filename cue in brief" : "Registered video in source order" };
    });
  }
  return { projectId, sequenceId, plan,
    render: { outputPath: input.videoPath, format: "mp4", width: input.width, height: input.height,
      frameRate: { value: rate, timescale: "1" } },
    fcpxml: { path: input.xmlPath, target: { provider: "final-cut", libraryUid: randomUUID(), eventUid: randomUUID(),
      projectUid: projectId, sequenceUid: sequenceId, ...(input.eventName ? { eventName: input.eventName } : {}) } },
  };
}

/** Keep the publisher's job authoritative. Never infer delivery from a dispatch. */
export function publishProgress(job: Omit<FinalCutProjectPublishJob, "nextAction"> & {
  nextAction: FinalCutProjectPublishJob["nextAction"] | "inspect";
}, expectedJobId: string) {
  if (job.jobId && job.jobId !== expectedJobId) throw new Error("FINAL_CUT_PUBLISH_PROOF_INVALID: job identity mismatch. Do not redispatch.");
  const guidance = deliveryGuidance(job);
  if (guidance.nextAction === "inspect" && (job.nextAction === "retry" || job.nextAction === "confirm-verification"
    || job.state === "verification-pending")) {
    job = { ...job, nextAction: "inspect", retryable: false };
  }
  if (!job.sourceTransactionId?.startsWith("headless-rough-cut:")) return job;
  const result = job.result;
  const readback = result?.semanticReadback;
  const nativeVerified = job.state === "verified";
  if (job.jobId !== expectedJobId || (nativeVerified && (
    !result?.verified || !result.sourceMediaIntegrity?.unchanged
    || !job.createdTarget?.projectId || !job.createdTarget.sequenceId
    || !isDeepStrictEqual(job.createdTarget, result.createdTarget)
    || result.sourceTransactionId !== job.sourceTransactionId || result.sourcePath !== job.sourcePath
    || result.targetLibraryPath !== job.targetLibraryPath
    || !readback?.verified || !/^[a-f0-9]{64}$/.test(readback.expectedDigest)
    || readback.expectedDigest !== readback.observedDigest
    || !FINAL_CUT_PUBLISH_READBACK_CHECKS.every(check => readback.checked?.includes(check))
  ))) throw new Error("FINAL_CUT_PUBLISH_PROOF_INVALID: job or native readback does not match. Do not redispatch.");
  if (job.nextAction === "inspect" && !nativeVerified) {
    return { ...job, nativeVerified, progress: "Native delivery unverified. Recovery inspection required.",
      next: { tool: "editor.native.recovery.evidence.inspect", arguments: {},
        instruction: "Retain the reservation. Do not retry import or request headed readback." } };
  }
  const args = { jobId: job.jobId };
  if (job.state === "awaiting-final-cut" && job.nextAction === "retry") {
    return { ...job, nativeVerified, progress: "Native handoff blocked before dispatch.",
      next: { tool: "artifact.publish.execute", arguments: args,
        instruction: "Resolve the reported prerequisite and ensure Final Cut Pro is ready. Only after fresh explicit approval retry this same job with confirm=true." } };
  }
  const next = job.state === "awaiting-confirmation" && job.nextAction === "confirm"
    ? { tool: "artifact.publish.execute", arguments: args, instruction: "Only after explicit approval of this native handoff add confirm=true." }
    : job.state === "verification-pending" && job.nextAction === "confirm-verification"
      ? { tool: "artifact.publish.execute", arguments: args, instruction: "Only after separate headed readback approval add confirm=true and confirmVerification=true. Never redispatch." }
      : nativeVerified || job.state === "failed" ? null : { tool: "artifact.publish.status", arguments: args };
  return { ...job, nativeVerified, progress: nativeVerified ? "Native readback matched." : `Native delivery unverified (${job.state}).`, next };
}
