import { createHash } from "node:crypto";
import { inventory } from "../team-a/inventory.mjs";

const media = name => createHash("sha256").update(name).digest("hex");

function store(rows) {
  const P = { order: rows.map(row => row.occurrenceId) };
  for (const row of rows) P[row.occurrenceId] = structuredClone(row);
  return {
    P,
    adjacent: { order: ["a"], a: { ...structuredClone(rows[0]), occurrenceId: "a", project: "adjacent" } },
    unrelated: { order: ["u"], u: { ...structuredClone(rows[0]), occurrenceId: "u", project: "unrelated",
      sourceDigest: media("other") } },
  };
}

// Model one edit per pair. Undo consumes the actual post-delete inventory.
function experiments({ id: fixtureId, observed }) {
  const full = store(observed);
  const cases = [];
  function add(id, operation, before, edit, variant = "picture") {
    const after = structuredClone(before);
    edit(after);
    cases.push({ fixtureId, id, operation, variant, before, after });
    return after;
  }
  const { adjacent, unrelated } = full;
  const empty = add("E01", "create", { adjacent, unrelated }, s => { s.P = { order: [] }; });
  const append = row => ({ P }) => {
    P.order.push(row.occurrenceId);
    P[row.occurrenceId] = structuredClone(row);
  };
  const first = add("E02", "first-append", empty, append(observed[0]));
  add("E03", "second-append", first, append(observed[1]));
  add("E04", "trim", full, ({ P }) => {
    const clip = P[P.order.at(-1)];
    clip.source[1]--;
    clip.timeline[1]--;
  });
  add("E05", "split", full, ({ P }) => {
    P.tail = { ...structuredClone(P.o1), occurrenceId: "tail" };
    for (const key of ["source", "timeline"]) {
      const mid = (P.o1[key][0] + P.o1[key][1]) / 2;
      P.o1[key][1] = mid;
      P.tail[key][0] = mid;
    }
    P.order.splice(1, 0, "tail");
  });
  function attach(id, kind, attributes, variant) {
    add(id, kind, full, ({ P }) => {
      P[kind] = { kind, anchor: P.order[0], ...attributes };
    }, variant);
  }
  attach("E06", "title", { lane: 1, timeline: [0, 12], text: "Toy" }, "connected");
  attach("E07", "bgm", { lane: -1, timeline: [0, 24], source: [0, 24],
    sourceDigest: media("toy-audio") }, "audio");
  attach("E08", "marker", { frame: 6 });
  const deleted = add("E09", "delete", full, ({ P }) => { delete P[P.order.pop()]; });
  add("E10", "undo", deleted, append(full.P[full.P.order.at(-1)]));
  const cut = observed[0].timeline[1];
  attach("T01", "transition", { to: "o2", timeline: [cut - 2, cut + 2] }, "transition");
  attach("C01", "connected-clip", { lane: 1, timeline: [4, 16], source: [12, 24],
    sourceDigest: observed[0].sourceDigest }, "connected");
  add("N01", "reopen", full, () => {}, "control");
  return cases;
}

export function corpus() {
  return inventory("A").fixtures.flatMap(experiments);
}
