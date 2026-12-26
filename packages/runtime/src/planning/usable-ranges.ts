import type { TimeRange } from "../domain/primitives.js";

/** Union eligibility only. Edit boundaries belong to the original observations. */
export function mergeRanges(ranges: TimeRange[], options: { preserveAdjacent?: boolean } = {}): TimeRange[] {
  const merged: TimeRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start || left.end - right.end)) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end || (options.preserveAdjacent && range.start === previous.end)) {
      merged.push(structuredClone(range));
      continue;
    }
    if (range.end > previous.end) {
      previous.end = range.end;
      delete previous.startTime;
      delete previous.durationTime;
    }
  }
  return merged;
}
