import { isDeepStrictEqual as equal } from "node:util";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut/fcpxml";
import { frame } from "./mapping.mjs";

// Separate authored XML coordinates, never compiled from predicted or expected IR.
export function reference(id, operation) {
  const long = id === "silent-680";
  const trim = operation === "trim";
  const swap = operation === "reorder";
  const marker = operation === "marker" ? '<marker start="6/24s" duration="1/24s" value="Review"/>' : "";
  const music = id === "connected"
    ? '<asset-clip ref="r3" name="c" lane="-1" offset="28/24s" start="12/24s" duration="12/24s" audioRole="music"/>' : "";
  const rows = long ? [
    ...(swap ? [["o2", 96, 0, 80], ["o1", 0, 80, 80]] : [["o1", 0, 0, 80], ["o2", 96, 80, 80]]),
    ["o3", 192, 160, 80], ["o4", 288, 240, 80], ["o5", 384, 320, 80],
    ["o6", 480, 400, 80], ["o7", 576, 480, 80], ["o8", 672, 560, 80], ["o9", 768, 640, trim ? 39 : 40],
  ] : swap ? [["o2", 24, 0, 24], ["o1", 0, 24, 24]] : [["o1", 0, 0, 24], ["o2", 24, 24, trim ? 23 : 24]];
  const spine = rows.map(([name, start, offset, duration]) =>
    `<asset-clip ref="r2" name="${name}" start="${start}/24s" offset="${offset ? offset + "/24s" : "0s"}" duration="${duration}/24s">${name === "o1" ? marker : music}</asset-clip>`).join("");
  return `<fcpxml version="1.11"><resources>
    <format id="r1" frameDuration="1/24s" width="1920" height="1080"/>
    <asset id="r2" name="S" start="0s" duration="40s" hasVideo="1" format="r1"><media-rep kind="original-media" src="file:///toy/S.mov"/></asset>
    <asset id="r3" name="A" start="0s" duration="5s" hasAudio="1"><media-rep kind="original-media" src="file:///toy/A.wav"/></asset>
    </resources><library><event name="Toy"><project name="P" uid="P">
    <sequence format="r1" duration="${(long ? 680 : 48) - Number(trim)}/24s"><spine>${spine}</spine></sequence>
    </project></event></library></fcpxml>`;
}

export function compareXml(timeline, xml) {
  const snapshot = FcpxmlDocumentAdapter.readProjectFromContent("/toy/reference.fcpxml", xml);
  const { timeline: read } = snapshot;
  const seq = timeline.sequence;
  const marker = m => [m.name, frame(m.startTime), frame(m.durationTime)];
  const clip = (c, source) => [c.name, source, frame(c.sourceStartTime), frame(c.startTime), frame(c.durationTime)];
  const expected = {
    project: timeline.project.name, duration: frame(seq.durationTime), grid: frame(seq.frameDuration),
    clips: seq.occurrences.map(c => clip(c, { S: "/toy/S.mov", A: "/toy/A.wav" }[c.mediaId])),
    markers: seq.markers.map(marker),
  };
  const observed = {
    project: snapshot.projectName, duration: frame(read.durationTime), grid: frame(read.frameDuration),
    clips: read.clips.map(c => clip(c, snapshot.media.find(m => m.mediaId === c.mediaId)?.source)),
    markers: read.markers.map(marker),
  };
  const connected = seq.occurrences.some(c => c.attachedTo) || read.clips.some(c => c.track !== 0);
  return {
    status: !equal(expected, observed) ? "mismatch" : connected ? "unknown" : "match",
    coverage: { sourceIdentity: "ambiguous", occurrences: "lossy", time: "exact", roles: "unsupported",
      connections: connected ? "ambiguous" : "unsupported", offsets: connected ? "lossy" : "exact" },
    expected, observed,
  };
}
