// Authored independently of the observation builder and dry-run planner.
// Tuples contain identity, source in, absolute timeline start and duration.
const micro = [["o1", 0, 0, 24], ["o2", 24, 24, 24]];
const long = [
  ["o1", 0, 0, 80], ["o2", 96, 80, 80], ["o3", 192, 160, 80],
  ["o4", 288, 240, 80], ["o5", 384, 320, 80], ["o6", 480, 400, 80],
  ["o7", 576, 480, 80], ["o8", 672, 560, 80], ["o9", 768, 640, 40],
];
const rational = n => ({ value: String(n), timescale: "24" });

export function expected(id, operation = "baseline") {
  const large = id === "silent-680";
  const clips = structuredClone(large ? long : micro);
  if (operation === "trim") clips[clips.length - 1] = large ? ["o9", 768, 640, 39] : ["o2", 24, 24, 23];
  if (operation === "reorder") clips.splice(0, 2, ...(large
    ? [["o2", 96, 0, 80], ["o1", 0, 80, 80]]
    : [["o2", 24, 0, 24], ["o1", 0, 24, 24]]));
  const occurrences = clips.map(([id, start, offset, length]) => ({
    id, name: id, mediaId: "S", role: "video", track: 0,
    sourceStartTime: rational(start), startTime: rational(offset), durationTime: rational(length),
  }));
  const resources = [{ id: "S", name: "S", mediaKind: "video",
    sourceDigest: "8981b3f1a5e0114ddae316cdf3a8724c2c63633660bcb2c22c5bb554b85b8c68" }];
  if (id === "connected") {
    resources.push({ id: "A", name: "A", mediaKind: "audio",
      sourceDigest: "47695c1e0decf01a006828ecf911b5d6e987bb60cab87ba79fa68ff1893495ab" });
    occurrences.push({ id: "c", name: "c", mediaId: "A", track: 1, role: "music", attachedTo: "o2",
      sourceStartTime: rational(12), startTime: rational(28), durationTime: rational(12) });
  }
  return {
    siblings: { unrelated: "7d10de8554ed5ca40f9d0f0e0f4375b5b338af3fb96d33c9b2f53b5289b8f4fe" },
    opaque: { unknown: [7, null] },
    timeline: {
      schemaVersion: 1, resources, project: { id: "P", name: "P" },
      revision: { id: "r1", sequence: 1, timestamp: "2026-12-28T00:00:00.000Z" },
      sequence: {
        id: "Q", name: "Q", occurrences, frameDuration: rational(1),
        durationTime: rational(operation === "trim" ? (large ? 679 : 47) : (large ? 680 : 48)),
        storyElements: [], captions: [], markers: operation === "marker"
          ? [{ id: "m1", name: "Review", startTime: rational(6), durationTime: rational(1) }] : [],
      },
    },
  };
}
