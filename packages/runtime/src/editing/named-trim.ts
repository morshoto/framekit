import type { ProjectSnapshot, RationalTime } from "../domain/index.js";
import { addRationalTimes, subtractRationalTimes } from "../timeline/rational-time.js";

export interface NamedTrim {
  request: string;
  protectedRanges: { start: RationalTime; end: RationalTime }[];
}

function compare(a: RationalTime, b: RationalTime) {
  return BigInt(subtractRationalTimes(a, b, "INVALID_OPERATION").value);
}

const zero = { value: "0", timescale: "1" };

export function planNamedTrim({ timeline }: ProjectSnapshot, input: NamedTrim) {
  const match = /^shorten (.+?) by (one|two|three|four|five|six|seven|eight|nine|ten|\d{1,9}(?:\.\d{1,9})?) seconds?\.?$/i.exec(input.request.trim());
  if (!match) throw new Error("UNSUPPORTED_REQUEST: use shorten the <name> shot by <amount> seconds");
  const name = match[1]!.trim().toLowerCase();
  // Articles and "shot" may themselves be part of a literal clip name.
  // Consider every interpretation together so none wins by matching first.
  const names = new Set([name, name.replace(/^the /, "")]);
  for (const phrase of [...names]) {
    const bare = phrase.replace(/ shot$/, "");
    names.add(bare);
    if (/^[a-z]{3,}ing$/.test(bare)) names.add(bare.slice(0, -3));
  }
  const candidates = timeline.clips.filter(c => names.has(c.name.trim().toLowerCase()));
  if (!candidates.length) throw new Error("TARGET_NOT_FOUND: no shot named " + name);
  if (candidates.length > 1) throw new Error("AMBIGUOUS_SHOT: select an occurrence by ID: " + candidates.map(c => c.id).join(", "));
  const clip = candidates[0]!;
  const total = timeline.durationTime;
  if (!total || !timeline.frameDuration || timeline.markers.length || timeline.captions.length
    || timeline.storyElements.length !== timeline.clips.length) {
    throw new Error("CAPABILITY_UNAVAILABLE: named trim requires a simple primary storyline");
  }
  let cursor = zero;
  const ids = new Set<string>();
  const stories = new Map(timeline.storyElements.map(story => [story.id, story]));
  for (const item of timeline.clips) {
    const story = stories.get(item.id);
    if (!item.id.trim() || ids.has(item.id) || !item.mediaId?.trim() || item.track !== 0 || item.attachedTo
      || story?.kind !== "asset-clip" || (story.lane ?? 0) !== 0 || story.attachedTo || story.mediaId !== item.mediaId
      || !story.startTime || !story.durationTime || compare(story.startTime, item.startTime)
      || compare(story.durationTime, item.durationTime) || compare(item.startTime, cursor) || compare(item.durationTime, zero) <= 0n) {
      throw new Error("CAPABILITY_UNAVAILABLE: expected unique contiguous primary media occurrences");
    }
    ids.add(item.id);
    cursor = addRationalTimes(cursor, item.durationTime);
  }
  if (compare(cursor, total)) throw new Error("INVALID_PROJECT_STATE: inconsistent sequence duration");
  const amount = match[2]!.toLowerCase();
  const word = "one two three four five six seven eight nine ten".split(" ").indexOf(amount) + 1;
  const delta = { value: word ? String(word) : amount.replace(".", ""), timescale: String(10 ** (amount.split(".")[1]?.length ?? 0)) };
  const durationTime = subtractRationalTimes(clip.durationTime, delta);
  if (compare(delta, zero) <= 0n || compare(durationTime, zero) <= 0n) {
    throw new Error("INVALID_OPERATION: shorten by less than the shot duration");
  }
  const cut = addRationalTimes(clip.startTime, durationTime);
  for (const { start, end } of input.protectedRanges) {
    if (compare(start, zero) < 0n || compare(start, end) >= 0n || compare(end, total) > 0n) {
      throw new Error("INVALID_OPERATION: invalid protected range");
    }
    if (compare(end, cut) > 0n) throw new Error("PROTECTED_RANGE: trim would remove or move protected material");
  }
  return {
    operation: { type: "trim-clip" as const, clipId: clip.id, durationTime,
      duration: Number(durationTime.value) / Number(durationTime.timescale), ripple: true },
    ripple: {
      shot: { id: clip.id, name: clip.name, before: clip.durationTime, after: durationTime },
      duration: { before: total, after: subtractRationalTimes(total, delta) },
      neighbors: timeline.clips.filter(c => c !== clip).map(c => ({
        id: c.id, name: c.name, before: c.startTime,
        after: compare(c.startTime, cut) < 0n ? c.startTime : subtractRationalTimes(c.startTime, delta),
      })),
    },
  };
}
