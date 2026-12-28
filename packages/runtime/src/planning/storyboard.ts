import { visualSourceTime, type VisualDiscovery } from "../domain/visual-observations.js";
import { decimalSeconds, parseRational } from "../timeline/rational-time.js";

/** Round inward on the first-video-relative clock, including for VFR sources. */
export function storyboardTickBounds(range: { start: number; end: number }, clock: Pick<VisualDiscovery["metadata"], "timebase" | "startPts" | "containerStartMicros">) {
  const origin = parseRational(visualSourceTime(clock, 0), "INVALID_TARGET");
  const tick = parseRational(clock.timebase, "INVALID_TARGET");
  if (tick.value <= 0n || !Number.isFinite(range.start) || !Number.isFinite(range.end)
      || range.start < 0 || range.end <= range.start) throw new Error("INVALID_TARGET: invalid storyboard range");
  function ticks(seconds: number, up: boolean) {
    const time = decimalSeconds(seconds);
    const relative = time.value * origin.timescale - origin.value * time.timescale;
    if (relative <= 0n) return 0;
    const denominator = time.timescale * origin.timescale * tick.value;
    const count = Number((relative * tick.timescale + (up ? denominator - 1n : 0n)) / denominator);
    if (!Number.isSafeInteger(count)) throw new Error("INVALID_TARGET: unsafe storyboard timestamp");
    return count;
  }
  return { start: ticks(range.start, true), end: ticks(range.end, false) };
}
