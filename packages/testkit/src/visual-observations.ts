import { visualFrameId, type VisualDiscovery } from "@framekit/runtime";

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
    metadata: { hasVideo: true, startPts: 190, durationTicks: 300, timebase: { value: "1", timescale: "100" } },
    provider: { backend: "ffmpeg", version: "fixture-1", policy: "local-visual-v1", maxFrames: 24 },
    frames, intervals: ranges.map((range, i) => ({ ...range, frameId: frames[i]!.id,
      motion: 0, contrast: 0, cut: false, black: !i, frozen: true })),
  };
}
