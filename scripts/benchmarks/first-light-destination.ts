import type { TimelineIr } from "@framekit/runtime";
import { compileDestinationFcpxml, type DestinationObservation } from "@framekit/final-cut/fcpxml";
import { pathToFileURL } from "node:url";

// Offline virtual filesystem. The media digest identifies the synthetic black video in the PR recipe.
const time = (frames: number) => ({ value: String(frames), timescale: "24" });
const source = "/media/Moka.mp4";
const url = "file:///media/Moka.mp4";

export function firstLight(): TimelineIr {
  // Independently transcribed in seconds from the original, unadjusted edit.
  const starts = [18, 32, 41, 52, 137, 150, 157, 175, 210, 263, 290.75];
  const cuts = [0, 2, 4, 5.5, 7, 9, 10.5, 12.5, 16, 18.5, 24.5, 26.5];
  return {
    schemaVersion: 1,
    project: { id: "project", name: "First Light" },
    revision: { id: "edit", sequence: 1, timestamp: "2026-12-25T00:00:00.000Z" },
    sequence: {
      storyElements: [], markers: [], captions: [], id: "sequence", name: "First Light", durationTime: time(636), frameDuration: time(1),
      occurrences: starts.map((start, index) => ({
        id: "shot-" + index, name: "Shot " + index, track: 0, role: "video", mediaId: "moka",
        startTime: time(cuts[index]! * 24), durationTime: time((cuts[index + 1]! - cuts[index]!) * 24),
        sourceStartTime: time(start * 24),
      })),
    },
    resources: [{
      id: "moka", name: "Moka.mp4", source, mediaKind: "video",
      metadata: { durationTime: time(7234), streams: [
        { kind: "video", width: 1920, height: 1080, frameRate: { value: "24", timescale: "1" } },
      ] },
    }],
  };
}

export const observation = {
  destinationUrl: "file:///fixtures/Review.fcpbundle",
  parentIdentity: "fixture-parent", destinationState: "absent", canonicalAncestors: true,
  media: [{ url, identity: "fixture-video", sha256: "5bf94179c7c907711f3b130dc2cb5bd3a2b44c1ed3502f0dc59404b021d63145" }],
} as const;
export function reference(snapshot: DestinationObservation = observation) {
  return compileDestinationFcpxml(firstLight(), {
    target: { provider: "final-cut", libraryUid: "new-library", eventUid: "new-event",
      eventName: "Morning Ritual", projectUid: "new-project", sequenceUid: "new-sequence" },
    version: "1.11",
  }, snapshot);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { xml, manifest, manifestSha256 } = reference();
  process.stdout.write(xml);
  console.error(JSON.stringify({ manifest, manifestSha256 }, null, 2));
}
