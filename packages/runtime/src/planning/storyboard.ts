import type { RationalTime } from "../domain/primitives.js";
import { decimalSeconds, parseRational } from "../timeline/rational-time.js";

/** Round inward on the first-video-relative clock, including for VFR sources. */
export function storyboardTickBounds(range: { start: number; end: number }, timebase: RationalTime) {
  const tick = parseRational(timebase, "INVALID_TARGET");
  if (tick.value <= 0n || !Number.isFinite(range.start) || !Number.isFinite(range.end)
      || range.start < 0 || range.end <= range.start) throw new Error("INVALID_TARGET: invalid storyboard range");
  function ticks(seconds: number, up: boolean) {
    const time = decimalSeconds(seconds);
    const denominator = time.timescale * tick.value;
    const count = Number((time.value * tick.timescale + (up ? denominator - 1n : 0n)) / denominator);
    if (!Number.isSafeInteger(count)) throw new Error("INVALID_TARGET: unsafe storyboard timestamp");
    return count;
  }
  return { start: ticks(range.start, true), end: ticks(range.end, false) };
}
