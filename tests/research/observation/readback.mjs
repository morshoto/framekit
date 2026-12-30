// Synthetic evidence only. No filesystem paths, editor calls or recovery authority.
import { isDeepStrictEqual } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod/v4";

const text = z.string().refine(value => value.trim().length > 0);
const integer = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive());
const frame = z.string().regex(/^\d+\/24s$/).transform(t => Number(t.split("/")[0])).pipe(z.int());
// Validate attributes and children in separate namespaces before flattening.
// "@" cannot be an XML element name, even in an otherwise valid document.
function element(attributes, children = {}) {
  return z.strictObject({ "@": z.strictObject(attributes), ...children })
    .transform(({ "@": values, ...nested }) => ({ ...values, ...nested }));
}

const clip = element({ name: text, ref: text, start: frame, offset: frame, duration: frame });
const asset = element({
  id: text, name: text, start: z.literal("0s"), duration: frame, hasVideo: z.literal("1"),
  format: text, hasAudio: z.enum(["0", "1"]).optional(),
}, {
  "media-rep": element({ kind: z.literal("original-media"), src: text }),
});
const format = element({
  id: text, width: integer, height: integer,
  frameDuration: z.string().regex(/^1\/[1-9]\d*s$/).transform(t => Number(t.slice(2, -1))).pipe(z.int()),
});
const sequence = element({ format: text, duration: frame }, {
  spine: z.strictObject({ "asset-clip": z.array(clip).min(1) }),
});
const project = element({ name: text }, { sequence });
const library = element({ location: text }, { event: element({ name: text }, { project }) });
const document = z.strictObject({
  fcpxml: element({ version: z.literal("1.15") }, { resources: z.strictObject({ format, asset }), library }),
});

// Deliberately restricted to the independently authored silent-680 interchange
// shape. Clip names are fixture labels, never authenticated occurrence IDs.
function exportFields(xml) {
  if (typeof xml !== "string" || /<!ENTITY|<!DOCTYPE(?! fcpxml>)/i.test(xml)
    || XMLValidator.validate(xml) !== true) return {};
  const parser = new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: "", attributesGroupName: "@",
    ignoreDeclaration: true, trimValues: false,
    tagValueProcessor: (_, value) => value.trim(), // Ignore indentation while preserving attribute values.
    isArray: (_, path) => path.endsWith(".asset-clip"),
  });
  const parsed = document.safeParse(parser.parse(xml));
  if (!parsed.success) return {};
  const { resources: { asset, format }, library } = parsed.data.fcpxml;
  const { project } = library.event;
  const clips = project.sequence.spine["asset-clip"];
  if (project.sequence.format !== format.id || asset.format !== format.id || asset.id === format.id
    || clips.some(c => c.ref !== asset.id || c.duration === 0 || c.start > asset.duration - c.duration)) return {};
  return {
    destination: library.location, event: library.event.name, project: project.name,
    source: asset["media-rep"].src, width: format.width, height: format.height, fps: format.frameDuration,
    frames: project.sequence.duration, audio: asset.hasAudio === undefined ? null : asset.hasAudio === "1",
    order: clips.map(c => c.name), sourceIn: clips.map(c => c.start),
    sourceOut: clips.map(c => c.start + c.duration), offsets: clips.map(c => c.offset),
  };
}

const identity = ["destination", "event", "project", "sequence"];
const witness = z.object({
  destination: text, event: text, project: text, sequence: text, revision: text,
  unrelated: text, sourceDigest: z.string().regex(/^[0-9a-f]{64}$/), offline: z.boolean(),
}).partial();

function normalize(row) {
  switch (row.route) {
    case "closed-cli": return row.closed === true ? exportFields(row.xml) : {};
    case "gui-xml": return exportFields(row.xml);
    case "extension": return { sequence: text.safeParse(row.sequence).data };
    case "ax": return { project: text.safeParse(row.project).data };
    case "synthetic-witness": return witness.safeParse(row).data ?? {};
    // Share callback and clipboard contents do not establish the observed target.
    default: return {};
  }
}

const observationBinding = z.object({
  route: z.enum(["closed-cli", "gui-xml", "extension", "ax", "share", "pasteboard", "synthetic-witness"]),
  operation: text, attempt: text, sample: z.int().positive(),
});

export function compare(expected, binding, row) {
  const { destination, event, project, sequence, revision, source, occurrences, width, height,
    fps, frames, audio, offline, unrelated } = expected;
  const target = {
    destination, event, project, sequence, revision, source, width, height, fps, frames, audio, offline, unrelated,
    sourceDigest: occurrences[0].sourceDigest, order: occurrences.map(c => c.occurrenceId),
    sourceIn: occurrences.map(c => c.source[0]), sourceOut: occurrences.map(c => c.source[1]),
    offsets: occurrences.map(c => c.timeline[0]),
  };
  const bound = observationBinding.safeParse(binding).success;
  const freshness = !bound || !row ? "unknown"
    : Object.keys(observationBinding.shape).every(k => row[k] === binding[k]) ? "match" : "mismatch";
  const values = freshness === "match" ? normalize(row) : {};
  const observed = {};
  const fields = {};
  for (const [key, value] of Object.entries(target)) {
    observed[key] = values[key] ?? null;
    fields[key] = observed[key] === null || value == null ? "unknown"
      : isDeepStrictEqual(observed[key], value) ? "match" : "mismatch";
  }
  const active = row?.route !== "synthetic-witness" ? "unknown"
    : identity.some(k => fields[k] === "mismatch") ? "mismatch"
    : identity.every(k => fields[k] === "match") ? "match" : "unknown";
  return { route: row?.route ?? null, freshness, observed, fields, active, terminal: false };
}

// Compare the pre-dispatch, immediate and later polls separately. Missing or
// ambiguous samples cannot demonstrate zero effects or exclude later writers.
export function history(before, after, binding, rows) {
  return [-1, 0, 1].map(delta => {
    if (!observationBinding.safeParse(binding).success || !Array.isArray(rows)) {
      return compare(delta < 0 ? before : after, binding, null);
    }
    const sample = binding.sample + delta;
    const matches = rows.filter(row => row?.route === binding.route && row.sample === sample);
    return compare(delta < 0 ? before : after, { ...binding, sample }, matches.length === 1 ? matches[0] : null);
  });
}
