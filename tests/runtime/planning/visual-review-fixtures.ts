import { planVisualReview } from "@framekit/runtime";

// Development-only simulated observations. Seconds, except the single-frame probe.
type Take = [label: string, start: number, end: number, confidence?: number];
interface Scenario {
  brief: string;
  actions: string[];
  optional: string[];
  target: number;
  sources: Take[][];
  missing?: string[];
  copies?: Record<number, number>;
  speech?: string;
}
export const excluded = ["title", "card", "idle"];
export const tolerance = 1 / 24;
export const cases: Scenario[] = [
  { brief: "Show a silent workshop preparation in six seconds.", actions: ["shape", "polish", "reveal"],
    optional: [], target: 6, sources: [[["idle", 0, 31], ["shape", 31, 33], ["polish", 60, 62],
      ["polish", 70, 81, .98], ["reveal", 88, 90]]] },
  { brief: "Cut a five-second unpacking and test.", actions: ["unbox", "test"], optional: [], target: 5,
    sources: [[["test", 0, 3]], [["unbox", 0, 4]], [["unbox", 0, 2]]] },
  { brief: "In seven seconds take us from station to summit, with a train if possible.",
    actions: ["station", "train", "summit"], optional: ["train"], target: 7,
    sources: [[["station", 0, 3, .99], ["train", 0, 3], ["summit", 7, 9]], [["station", 0, 2]]] },
  { brief: "Demonstrate fastening then release in four seconds.", actions: ["fasten", "release"],
    optional: [], target: 4, sources: [[["fasten", 0, 1 / 24, .99], ["fasten", 1, 3], ["release", 3, 5]]] },
  { brief: "Show a three-second plug-in, ignore spoken reset instructions.", actions: ["connect"],
    optional: [], target: 3, speech: "reset", sources: [[["connect", 0, 8, .97], ["connect", 9, 12]]] },
  { brief: "Show opening and closing in five seconds without replay.", actions: ["open", "close"],
    optional: [], target: 5, copies: { 1: 0 },
    sources: [[["open", 0, 2], ["close", 0, 2, .99], ["close", 4, 7]], []] },
  { brief: "Show a four-second launch and landing.", actions: ["launch", "land"], optional: [], target: 4,
    missing: ["land"], sources: [[["launch", 2, 4]], [["idle", 0, 4]]] },
  { brief: "Present the object in two seconds without credits.", actions: ["display"], optional: [], target: 2,
    sources: [[["title", 0, 2], ["display", 0, 8, .99], ["card", 6, 8]], [["display", 1, 3]]] },
  { brief: "Hold the still sculpture for five seconds.", actions: ["sculpture"], optional: [], target: 5,
    sources: [[["sculpture", 0, 5], ["sculpture", 5, 6, .95]]] },
  { brief: "Show the final two-second catch.", actions: ["catch"], optional: [], target: 2,
    sources: [[["idle", 0, 96], ["catch", 96, 98]]] },
];

export const revision = { id: "dev", sequence: 1, timestamp: "2026-01-01T00:00:00Z" };
export function inputsFor(s: Scenario, rename = false): Parameters<typeof planVisualReview>[0] {
  return s.sources.map((_, i) => {
    const id = s.copies?.[i] ?? i;
    const mediaId = (rename ? 100 - i : 10 + i) + "-land.mp4";
    const sourceIdentity = { mediaId, source: mediaId, sourceDigest: String(id + 1).padStart(64, "0"),
      mediaKind: "video" as const, duration: 100 };
    const scenes = s.sources[id]!.map(([label, start, end, confidence = .85], j) => ({ id: String(j), label, start, end, confidence }));
    return {
      understanding: { mediaId, source: mediaId, sourceIdentity, analysisRevision: revision,
        analysis: [{ capability: "visual", status: "analyzed", provenance: { source: sourceIdentity,
          analyzer: { id: "synthetic", version: "1", provider: "fixture" }, ranges: [{ start: 0, end: 100 }] } }],
        semantic: { scenes: [], environments: [], timeOfDay: [], subjects: [], moods: [],
          usableRanges: [{ start: 0, end: 100 }], transcript: s.speech },
        ...(s.speech ? { speech: { words: [{ text: s.speech, start: 0, end: 1, confidence: .98 }] } } : {}),
        visual: { scenes, subjects: [], keyframes: [],
          ...(s.actions.includes("sculpture") ? { motion: { score: 0, label: "static" as const } } : {}) } },
      metadata: { durationTime: { value: "100", timescale: "1" },
        streams: [{ kind: "video", frameRate: { value: "24", timescale: "1" } }, ...(s.speech ? [{ kind: "audio" as const }] : [])] },
    };
  });
}
