import { isDeepStrictEqual as equal } from "node:util";
import { createHash } from "node:crypto";
import { validateTimelineIr } from "@framekit/runtime";

export const digest = text => createHash("sha256").update(text).digest("hex");
const integer = n => Number.isSafeInteger(n) && n >= 0;
const label = s => typeof s === "string" && s.trim().length > 0;
const time = frames => ({ value: String(frames), timescale: "24" });

export function frame(t) {
  if (typeof t?.value !== "string" || typeof t.timescale !== "string" ||
      !/^\d+$/.test(t.value) || !/^\d+$/.test(t.timescale)) throw new Error("invalid time");
  const n = BigInt(t.value) * 24n;
  const d = BigInt(t.timescale);
  if (!d || n % d || !integer(Number(n / d))) throw new Error("off grid");
  return Number(n / d);
}

// Offsets on connected observations are relative to the parent's timeline start.
export function observation(id) {
  if (!["micro", "silent-680", "connected"].includes(id)) throw new Error("unknown fixture");
  const long = id === "silent-680";
  const resources = [{ id: "S", kind: "video", digest: digest("toy-source-S") }];
  const clips = Array.from({ length: long ? 9 : 2 }, (_, i) => ({
    id: "o" + (i + 1), source: "S", inFrame: i * (long ? 96 : 24),
    offset: i * (long ? 80 : 24), length: long ? (i === 8 ? 40 : 80) : 24,
    role: "video", track: 0,
  }));
  if (id === "connected") {
    resources.push({ id: "A", kind: "audio", digest: digest("toy-audio") });
    clips.push({ id: "c", source: "A", inFrame: 12, offset: 4, length: 12, role: "music", track: 1, parent: "o2" });
  }
  return {
    fixtureId: id, project: "P", sequence: "Q", fps: 24, duration: long ? 680 : 48,
    revision: { id: "r1", sequence: 1, timestamp: "2026-12-28T00:00:00.000Z" },
    resources, clips, markers: [], siblings: { unrelated: digest("sibling") }, opaque: { unknown: [7, null] },
  };
}

export function toIr(input) {
  const raw = structuredClone(input);
  const coverage = { sourceIdentity: "exact", occurrences: "exact", time: "exact",
    roles: "exact", connections: "exact", offsets: "exact", opaque: "unsupported" };
  const reject = () => ({ timeline: null, coverage, unmapped: raw });
  if (!Array.isArray(raw?.clips) || !Array.isArray(raw.resources) || !Array.isArray(raw.markers) ||
      !label(raw.project) || !label(raw.sequence) || !raw.revision) {
    for (const key of Object.keys(coverage)) coverage[key] = "unsupported";
    return reject();
  }
  const { clips, resources } = raw;
  if ([clips, resources, raw.markers].some(rows => Array.from(rows).some(r => !r || typeof r !== "object"))) {
    coverage.occurrences = "ambiguous";
    return reject();
  }
  const unique = rows => rows.every(r => label(r?.id)) && new Set(rows.map(r => r.id)).size === rows.length;
  if (!unique(clips)) coverage.occurrences = "ambiguous";
  if (!unique(resources) || resources.some(r => !/^[a-f0-9]{64}$/.test(r.digest) ||
      !["video", "audio"].includes(r.kind))) coverage.sourceIdentity = "ambiguous";
  if (raw.fps !== 24 || !integer(raw.duration)) coverage.time = "unsupported";
  if (!unique(raw.markers) || raw.markers.some(m => !label(m.name) || !integer(m.frame) || !integer(m.length) ||
      m.frame + m.length > raw.duration)) {
    coverage.time = "unsupported";
  }
  for (const c of clips) {
    if (!resources.some(r => r.id === c.source)) coverage.sourceIdentity = "ambiguous";
    if (!integer(c.inFrame) || !integer(c.length) || !c.length) coverage.time = "unsupported";
    if (!integer(c.inFrame + c.length)) coverage.time = "unsupported";
    const anchor = c.track ? clips.find(p => p.id === c.parent && p.track === 0) : null;
    if (!integer(c.offset) || c.offset + c.length > (anchor?.length ?? raw.duration)) {
      coverage.offsets = "unsupported";
    }
    if (!["video", "audio", "music"].includes(c.role)) coverage.roles = c.role == null ? "unsupported" : "lossy";
    if (!integer(c.track) || (c.track === 0 ? c.parent !== undefined :
        !anchor)) coverage.connections = "ambiguous";
  }
  if (Object.entries(coverage).some(([key, value]) => key !== "opaque" && value !== "exact")) return reject();
  const timeline = {
    schemaVersion: 1, project: { id: raw.project, name: raw.project }, revision: structuredClone(raw.revision),
    resources: resources.map(r => ({ id: r.id, name: r.id, mediaKind: r.kind, sourceDigest: r.digest })),
    sequence: {
      id: raw.sequence, name: raw.sequence, durationTime: time(raw.duration), frameDuration: time(1),
      occurrences: clips.map(c => ({
        id: c.id, name: c.id, mediaId: c.source, track: c.track, role: c.role,
        sourceStartTime: time(c.inFrame), durationTime: time(c.length),
        startTime: time(c.offset + (c.track ? clips.find(p => p.id === c.parent).offset : 0)),
        ...(c.track ? { attachedTo: c.parent } : {}),
      })),
      storyElements: [], captions: [],
      markers: raw.markers.map(m => ({ id: m.id, name: m.name, startTime: time(m.frame), durationTime: time(m.length) })),
    },
  };
  try {
    validateTimelineIr(timeline);
  } catch {
    coverage.structure = "unsupported";
    return reject();
  }
  return { timeline, coverage, raw };
}

// Express all supported time fields in frames before checking for dropped IR data.
export function normalized(timeline) {
  const copy = structuredClone(timeline);
  const seq = copy.sequence;
  for (const item of [seq, ...seq.occurrences, ...seq.markers]) {
    for (const key of ["startTime", "sourceStartTime", "durationTime", "frameDuration"]) {
      if (Object.hasOwn(item, key)) item[key] = time(frame(item[key]));
    }
  }
  return copy;
}

export function fromIr({ timeline, raw }) {
  validateTimelineIr(timeline);
  const seq = timeline.sequence;
  if (frame(seq.frameDuration) !== 1) throw new Error("unsupported rate");
  const result = structuredClone(raw);
  result.project = timeline.project.id;
  result.sequence = seq.id;
  result.revision = structuredClone(timeline.revision);
  result.duration = frame(seq.durationTime);
  result.resources = timeline.resources.map(r => ({
    ...result.resources.find(x => x.id === r.id), id: r.id, digest: r.sourceDigest, kind: r.mediaKind,
  }));
  result.clips = seq.occurrences.map(c => {
    const prior = result.clips.find(x => x.id === c.id);
    const clip = { ...prior, id: c.id, source: c.mediaId, track: c.track, role: c.role,
      inFrame: frame(c.sourceStartTime), length: frame(c.durationTime), offset: frame(c.startTime) };
    delete clip.parent;
    if (c.attachedTo) {
      clip.parent = c.attachedTo;
      clip.offset -= frame(seq.occurrences.find(p => p.id === c.attachedTo).startTime);
    }
    return clip;
  });
  result.markers = seq.markers.map(m => ({ ...result.markers.find(x => x.id === m.id),
    id: m.id, name: m.name, frame: frame(m.startTime), length: frame(m.durationTime) }));
  if (!equal(toIr(result).timeline, normalized(timeline))) throw new Error("unsupported reverse mapping");
  return result;
}
