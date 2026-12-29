import { isDeepStrictEqual as equal } from "node:util";
import { digest, fromIr, normalized, observation, toIr } from "./mapping.mjs";

export function compare(reference, candidate) {
  if (!candidate?.timeline || !candidate.raw) return { status: "unknown" };
  const differences = [];
  const shape = observation(candidate.raw.fixtureId);
  const extra = (row, template) => Object.keys(row).some(k => !Object.hasOwn(template, k));
  if (extra(candidate.raw, shape) ||
      candidate.raw.clips.some(c => extra(c, shape.clips.find(r => r.id === c.id) ?? {})) ||
      candidate.raw.resources.some(r => extra(r, shape.resources[0])) ||
      candidate.raw.markers.some(m => extra(m, { id: 1, name: 1, frame: 1, length: 1 }))) {
    return { status: "unknown", differences: ["unclassified fields"] };
  }
  if (!equal(reference.siblings, candidate.raw.siblings)) differences.push("siblings");
  if (!equal(reference.opaque, candidate.raw.opaque)) differences.push("opaque");
  try {
    const actual = normalized(candidate.timeline);
    for (const key of ["resources", "project", "sequence", "revision"]) {
      if (!equal(actual[key], reference.timeline[key])) differences.push(key);
    }
    if (!equal(fromIr(candidate), candidate.raw)) differences.push("observation");
  } catch {
    differences.push("unsupported");
  }
  return { status: differences.length ? "mismatch" : "match", differences };
}

// Deliberately closed to these exact baselines. No provider commands or execution path.
export function plan(source, request) {
  const baseline = observation(source.fixtureId);
  if (!equal(source.revision, baseline.revision) || request.revision !== baseline.revision.id) {
    throw new Error("stale revision");
  }
  if (!toIr(source).timeline) throw new Error("ambiguous observation");
  const { operation, revision } = request;
  if (!equal(request, { operation, revision }) || !equal(source, baseline)) throw new Error("unsupported side effects");
  const next = structuredClone(source);
  const primary = next.clips.filter(c => c.track === 0);
  const [first, second] = primary;
  const affected = [];
  const invariants = ["source digests", "roles", "connections", "opaque fields", "other projects"];
  if (operation === "marker") {
    next.markers.push({ id: "m1", name: "Review", frame: first.offset + 6, length: 1 });
    affected.push(first.id, "m1");
    invariants.push("all clip ranges and order");
  } else if (operation === "trim") {
    const last = primary.at(-1);
    last.length--;
    next.duration--;
    affected.push(last.id, next.sequence);
    invariants.push("all in points and offsets", "other clip lengths");
  } else if (operation === "reorder" && next.clips.every(c => c.track === 0)) {
    second.offset = first.offset;
    first.offset = second.offset + second.length;
    next.clips.splice(0, 2, second, first);
    affected.push(first.id, second.id);
    invariants.push("all source ranges", "sequence duration");
  } else throw new Error("unsupported operation or connection movement");
  return {
    executable: false, operation, affected, invariants, revision,
    fingerprint: digest(JSON.stringify(source)),
    preconditions: ["exact fixture and revision", "unique occurrences", "24 fps integer ranges",
      "no unmodeled side effects"],
    predicted: toIr(next),
  };
}
