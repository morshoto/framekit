import { isDeepStrictEqual } from "node:util";
import { verifyLocalMediaSource, type MediaSourceIdentity, type VisualDiscovery } from "@framekit/runtime";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

type Evidence = VisualDiscovery & { limitations: string[] };
export interface ReviewHost {
  directory: string;
  sharing: "agent" | "local-review";
  discover(source: MediaSourceIdentity, options: { signal: AbortSignal; targetSeconds?: number }): Promise<Evidence>;
  now?: () => number;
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
    const key = JSON.stringify([target.projectId, target.expectedRevision, source, target.targetSeconds]);
    const now = this.host.now?.() ?? Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expires > now) return cached.evidence;
    const evidence = await this.host.discover(source, { signal, targetSeconds: target.targetSeconds });
    signal.throwIfAborted();
    if (!isDeepStrictEqual(source, await registeredVideo(this.projects, target, signal))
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
}
