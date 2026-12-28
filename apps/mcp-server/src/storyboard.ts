import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HeadlessCreativeBriefService, HeadlessProjectWorkflow } from "@framekit/headless-application";
import { storyboardPanels, storyboardTickBounds, validateVisualDiscovery, visualSourceTime } from "@framekit/runtime";
import { registeredVideo, type ReviewHost } from "./frame-review.js";

type Request = Parameters<HeadlessCreativeBriefService["planScenes"]>[0] & { offset?: number; limit?: number };

export async function reviewStoryboard(briefs: HeadlessCreativeBriefService, projects: HeadlessProjectWorkflow,
  host: ReviewHost | undefined, input: Request, signal: AbortSignal) {
  if (!host) throw new Error("VISUAL_UNAVAILABLE: configure local frame review");
  const { sharing, directory } = host;
  const plan = await briefs.planScenes(input);
  const slots = storyboardPanels(plan);
  const { offset = 0, limit = 8 } = input;
  if (offset && offset >= slots.length) throw new Error("INVALID_OFFSET: refresh the storyboard");
  const panels = [];
  const images: { type: "image"; mimeType: "image/png"; data: string }[] = [];
  const written: string[] = [];
  const work = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  try {
    for (const slot of slots.slice(offset, offset + limit)) {
      work.throwIfAborted();
      const range = slot.evidence;
      if (!range) { panels.push(slot); continue; }
      const target = { projectId: input.projectId, expectedRevision: input.expectedRevision, mediaId: range.sourceId };
      const source = await registeredVideo(projects, target, work).catch(error => {
        if (error instanceof Error && error.message.startsWith("VISUAL_UNAVAILABLE:")) return undefined;
        throw error;
      });
      const discovery = source && await host.discover(source, { signal: work, targetRange: { start: range.start, end: range.end } })
        .catch(error => {
          work.throwIfAborted();
          if (error instanceof Error && /^(INVALID_TARGET|MEDIA_PROBE_FAILED|DEPENDENCY_MISSING|EXTERNAL_PROVIDER_SELECTED):/.test(error.message)) return undefined;
          throw error;
        });
      if (!source || !discovery?.frames.length) {
        panels.push({ ...slot, status: "uncertain",
          suggestion: `Check local video decoding and supply a range containing a complete frame of “${slot.requirement}”.` });
        continue;
      }
      const rows = validateVisualDiscovery(source, discovery);
      const { timebase, startPts, containerStartMicros } = discovery.metadata;
      const bounds = storyboardTickBounds(range, discovery.metadata);
      const { start, end, id, mimeType, data } = rows[0]!.frame;
      if (rows.length !== 1 || start < bounds.start || end > bounds.end ||
        discovery.sourceDigest !== range.sourceDigest?.replace(/^sha256:/, "")) {
        throw new Error("VISUAL_INVALID: storyboard sample does not match the declared source range");
      }
      const frame = { id, start, end, timebase, startPts, containerStartMicros,
        sourceStart: visualSourceTime(discovery.metadata, start), sourceEnd: visualSourceTime(discovery.metadata, end), mimeType };
      const panel = { ...slot, status: plan.status === "proposed" ? "candidate" : "uncertain" };
      if (sharing === "agent") {
        panels.push({ ...panel, frame: { ...frame, imageIndex: images.length } });
        images.push({ type: "image", mimeType, data });
      } else {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const localFile = randomUUID() + ".png";
        const path = join(directory, localFile);
        await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600, flag: "wx" });
        written.push(path);
        panels.push({ ...panel, frame: { ...frame, localFile } });
      }
    }
    if (host.sharing !== sharing || !isDeepStrictEqual(plan, await briefs.planScenes(input))) {
      throw new Error("STORYBOARD_STALE: refresh the brief and project before review");
    }
    work.throwIfAborted();
    const next = offset + panels.length;
    const metadata = { schemaVersion: 1, binding: plan.binding, planStatus: plan.status, frameDuration: plan.frameDuration,
      reviewRequired: true, sharing, panels, total: slots.length, offset, ...(next < slots.length ? { nextOffset: next } : {}),
      missingEvents: plan.missingEvents, conflicts: plan.conflicts,
      notice: "Candidate stills do not verify actions or authorize edits. Local files are under visual-reviews in the state directory." };
    return { content: [{ type: "text" as const, text: JSON.stringify(metadata) }, ...images] };
  } catch (error) {
    await Promise.allSettled(written.map(path => rm(path, { force: true })));
    throw error;
  }
}
