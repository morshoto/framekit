import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Hand-authored [source in, source out, timeline in, timeline out] at 24 fps.
// Neither the store builder nor the inspector imports these ranges.
const frames = {
  micro: [[0, 24, 0, 24], [24, 48, 24, 48]],
  "silent-680": [
    [0, 80, 0, 80], [96, 176, 80, 160], [192, 272, 160, 240],
    [288, 368, 240, 320], [384, 464, 320, 400], [480, 560, 400, 480],
    [576, 656, 480, 560], [672, 752, 560, 640], [768, 808, 640, 680],
  ],
};

export function truth(id) {
  const sourceDigest = createHash("sha256").update("toy-source-S").digest("hex");
  const rows = frames[id].map(([start, end, offset, out], i) => ({
    project: "P", occurrenceId: "o" + (i + 1), sourceDigest,
    source: [start, end], timeline: [offset, out],
  }));
  return {
    rows, project: "P", order: rows.map(row => row.occurrenceId),
    occurrenceIds: rows.map(row => row.occurrenceId).sort(),
    sourceRanges: rows.map(row => row.source), offsets: rows.map(row => row.timeline[0]),
    duration: rows.at(-1).timeline[1], missingMedia: rows.map(() => false),
  };
}

const label = x => typeof x === "string" && x.trim().length > 0;
const frame = x => Number.isSafeInteger(x) && x >= 0;
const identities = x => Array.from(x).every(label) && new Set(x).size === x.length;
const valid = {
  project: label, order: identities, occurrenceIds: identities,
  sourceRanges: x => Array.from(x).every(r => Array.isArray(r) && r.length === 2 &&
    frame(r[0]) && frame(r[1]) && r[1] > r[0]),
  offsets: x => Array.from(x).every(frame),
  duration: x => frame(x) && x > 0,
  missingMedia: x => Array.from(x).every(value => typeof value === "boolean"),
};

export function score(expected, values) {
  const fields = {};
  const counts = { exact: 0, mismatch: 0, unknown: 0 };
  for (const [key, check] of Object.entries(valid)) {
    const reference = expected[key];
    const value = values[key];
    const complete = !Array.isArray(reference) || (Array.isArray(value) && value.length === reference.length);
    const observed = complete && check(value) ? (key === "occurrenceIds" ? [...value].sort() : value) : null;
    const status = observed === null ? "unknown" : isDeepStrictEqual(reference, observed) ? "exact" : "mismatch";
    counts[status]++;
    fields[key] = { expected: reference, observed, status };
  }
  return { fields, counts };
}
