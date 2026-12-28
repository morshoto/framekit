import { VisualObservationService, visualFrameId, type VisualDiscovery } from "@framekit/runtime";

/** Synthetic black and white PNGs separated by an unobserved second. No labels are measured. */
export function visualObservationFixture(sourceDigest = "a".repeat(64)): VisualDiscovery {
  const frames = [
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADklEQVR4nGNkAAMWCAUAADgABkRoBWYAAAAASUVORK5CYII=",
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAE0lEQVR4nGP8+/cvAwMDCwMYAAAjzAL962fXNwAAAABJRU5ErkJggg==",
  ].map((data, i) => {
    const bounds = { start: 20 + 200 * i, end: 30 + 200 * i };
    return { ...bounds, data, mimeType: "image/png" as const, id: visualFrameId(sourceDigest, bounds, Buffer.from(data, "base64")) };
  });
  const ranges = [{ start: 0, end: 100 }, { start: 200, end: 300 }];
  return {
    sourceDigest, status: "partial", coverage: { frames: 20, ranges },
    metadata: { hasVideo: true, containerStartMicros: 1_900_000, startPts: 190, durationTicks: 300, timebase: { value: "1", timescale: "100" } },
    provider: { backend: "ffmpeg", version: "fixture-1", policy: "local-visual-v1", maxFrames: 24 },
    frames, intervals: ranges.map((range, i) => ({ ...range, frameId: frames[i]!.id,
      motion: 0, contrast: 0, cut: false, black: !i, frozen: true })),
  };
}

/** Caller owns the temporary directory. Exercise the same page and submission path as real reviews. */
export async function validatedVisualObservationFixture(directory: string) {
  const { createHash, randomUUID } = await import("node:crypto");
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const source = join(directory, randomUUID() + ".mov");
  const bytes = "synthetic video fixture";
  await writeFile(source, bytes, { flag: "wx" });
  const sourceDigest = createHash("sha256").update(bytes).digest("hex");
  const service = new VisualObservationService({
    directory: source + ".reviews",
    load: async () => ({
      projectId: "fixture", revision: { id: "r1", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
      source: { mediaId: "clip", source, sourceDigest, mediaKind: "video", duration: 3 },
      access: { kind: "agent", reviewerId: "fixture" },
    }),
    discover: async () => visualObservationFixture(sourceDigest),
  });
  const page = await service.issuePage(0, 1);
  const { id: frameId, start, end } = page.frames[0]!;
  const observation = await service.submit({ pageId: page.pageId, sourceDigest, frameId, start, end,
    kind: "interpretation", label: "pour", confidence: 0.72 });
  return { observation, plan: await service.plan(["pour"]) };
}
