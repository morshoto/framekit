import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import type { decodeMotion } from "@framekit/headless-renderer";
import type { FramekitRenderAndVerifyResult } from "@framekit/runtime";
import { z } from "zod/v4";
import { registeredVideo, type FrameReviews, type ReviewHost } from "./frame-review.js";
import { revisionValueSchema } from "./revision-schema.js";

const windowFields = {
  centerSeconds: z.number().finite().nonnegative(),
  radiusSeconds: z.number().finite().positive().max(1),
  expectedRevision: revisionValueSchema,
};
export const sourceMotionSchema = z.object({ ...windowFields, mediaId: z.string().min(1) }).strict();
export const renderMotionSchema = z.object({ ...windowFields, artifactDigest: z.string().min(1) }).strict();
type MotionTarget = ({ projectId: string } & z.output<typeof sourceMotionSchema>)
  | ({ renderId: string } & z.output<typeof renderMotionSchema>);

async function resolveMotion(projects: HeadlessProjectWorkflow, target: MotionTarget, signal: AbortSignal) {
  signal.throwIfAborted();
  if ("mediaId" in target) {
    const source = await registeredVideo(projects, target, signal);
    return { path: source.source, identity: { projectId: target.projectId, mediaId: target.mediaId,
      sourceDigest: source.sourceDigest, revision: target.expectedRevision } };
  }
  const { renderId, expectedRevision, artifactDigest } = target;
  const record = await projects.inspectRender(renderId);
  const checked = await projects.reverifyRender(renderId);
  const path = (record.outcome as FramekitRenderAndVerifyResult | undefined)?.render?.output?.path;
  if (!path || checked.status !== "verified" || !checked.observation ||
      checked.observation.fileDigest !== artifactDigest || !isDeepStrictEqual(checked.observation.revision, expectedRevision) ||
      !isDeepStrictEqual(record, await projects.inspectRender(renderId))) {
    throw new Error("MOTION_STALE: inspect and reverify the render before sampling");
  }
  return { path, record, identity: { renderId, revision: expectedRevision, artifactDigest } };
}

export async function reviewMotion(projects: HeadlessProjectWorkflow, host: ReviewHost | undefined,
  decode: typeof decodeMotion | undefined, target: MotionTarget, signal: AbortSignal, frames?: FrameReviews) {
  if (!host || !decode) throw new Error("MOTION_UNAVAILABLE: local motion review is not configured");
  const { sharing, directory } = host;
  const before = await resolveMotion(projects, target, signal);
  const { playback, samples, ...timing } = await decode(before.path, target, signal).catch(error => {
    signal.throwIfAborted();
    if (error instanceof Error && /^MOTION_(INVALID|UNAVAILABLE):/.test(error.message)) throw error;
    throw new Error("MOTION_UNAVAILABLE: check video timestamps and local FFmpeg support");
  });
  const written: string[] = [];
  async function save(bytes: Buffer, extension: string) {
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const localFile = randomUUID() + extension;
    const path = join(directory, localFile);
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    written.push(path);
    return localFile;
  }
  try {
    const images = [];
    const sequence = [];
    for (const { data, ...sample } of samples) {
      if (sharing === "agent") {
        sequence.push({ ...sample, imageIndex: images.length });
        images.push({ type: "image" as const, mimeType: "image/png", data });
      } else {
        sequence.push({ ...sample, localFile: await save(Buffer.from(data, "base64"), ".png") });
      }
    }
    const clip = playback ? { status: "local", mimeType: "video/mp4", audio: false, localFile: await save(playback, ".mp4") }
      : { status: "unavailable", reason: "Local encoding unavailable, discontinuous timestamps or frame-aligned duration exceeds the limit." };
    if (sharing !== host.sharing || !isDeepStrictEqual(before, await resolveMotion(projects, target, signal))) {
      throw new Error("MOTION_STALE: media changed during review");
    }
    signal.throwIfAborted();
    if (frames && playback && "mediaId" in target && before.identity.sourceDigest) {
      const id = frames.rememberPlayback(target, before.identity.sourceDigest, timing);
      Object.assign(clip, { id });
    }
    const metadata = { ...before.identity, ...timing, sharing, playback: clip, sequence: "sampled-stills", samples: sequence,
      ...("mediaId" in target ? {
        nextAction: "For broad discovery use frameReview with positions for up to 12 distinct times per source. Use sourceMotion to verify candidate intervals. Confirm timing only after watching the entire matching local playback.",
      } : {}),
      notice: "Ordered stills only. Do not infer activity between samples. Inspect local files under visual-reviews in the state directory." };
    return { content: [{ type: "text" as const, text: JSON.stringify(metadata) }, ...images] };
  } catch (error) {
    await Promise.allSettled(written.map(path => rm(path, { force: true })));
    throw error;
  }
}
