import type { VisualQualityObservation, VisualScene } from "../domain/media.js";
import type { RationalTime, TimeRange } from "../domain/primitives.js";
import { parseRational } from "../timeline/rational-time.js";

interface ActionInput {
  action: VisualScene;
  scenes: VisualScene[];
  quality: VisualQualityObservation[];
  duration: number;
  frame: RationalTime;
  margin: number;
  speech?: TimeRange[];
}

function equivalent(a: VisualScene, b: VisualScene) {
  const normalize = (text = "") => text.toLowerCase().match(/[\p{L}\d]+/gu)?.filter(term => !["the", "a", "an"].includes(term)).join(" ");
  return !!normalize(a.label) && normalize(a.label) === normalize(b.label);
}

const review = (reason: string) => ({ status: "review" as const, reason, reviewRequired: true });

/** Preserve the whole observed action. Never subtract a low-quality interval from its interior. */
export function proposeActionRange({ action, scenes, duration, frame, speech, quality, margin }: ActionInput) {
  const valid = (r: TimeRange) => r.start >= 0 && r.end > r.start && r.end <= duration;
  if (!Number.isFinite(duration) || !valid(action) || !action.label || !(action.confidence! >= 0.7)
    || !Number.isFinite(margin) || margin < 0 || margin > 2 || speech?.some(r => !valid(r)))
    return review("Uncertain action, clock or speech bounds. Preserve the take for review.");
  const ordered = [...scenes].sort((a, b) => a.start - b.start);
  const at = ordered.findIndex(item => item.id === action.id && item.start === action.start && item.end === action.end && item.label === action.label);
  if (at < 0) return review("The action is absent from current observations.");
  let first = at, last = at;
  while (first > 0 && ordered[first - 1]!.end >= ordered[first]!.start && !ordered[first]!.cut
    && equivalent(ordered[first - 1]!, action)) first--;
  while (last + 1 < ordered.length && ordered[last + 1]!.start <= ordered[last]!.end && !ordered[last + 1]!.cut
    && equivalent(ordered[last + 1]!, action)) last++;
  const protectedAction = { start: ordered[first]!.start, end: Math.max(...ordered.slice(first, last + 1).map(scene => scene.end)) };
  if (!valid(protectedAction)) return review("Incomplete action coverage.");
  let clock;
  try { clock = parseRational(frame, "ACTION_CLOCK"); } catch { return review("Invalid frame duration."); }
  const step = Number(clock.value) / Number(clock.timescale);
  if (!(step > 0) || !Number.isSafeInteger(Math.ceil(duration / step))) return review("Unsupported frame clock.");
  const seconds = (n: number) => Number(BigInt(n) * clock.value) / Number(clock.timescale);
  const time = (n: number) => ({ value: String(BigInt(n) * clock.value), timescale: String(clock.timescale) });
  const limit = Math.floor(duration / step + 1e-8);
  let start = protectedAction.start, end = protectedAction.end;
  let left = 0, right = 0;
  const spans = new Set<TimeRange>();
  // Rounding can reach another word. Expand until both boundaries are stable.
  for (;;) {
    left = Math.max(0, Math.floor((start - margin) / step + 1e-8));
    right = Math.min(limit, Math.ceil((end + margin) / step - 1e-8));
    const before = spans.size;
    for (const span of speech ?? []) {
      if (span.start < seconds(right) && span.end > seconds(left)) {
        spans.add(span);
        start = Math.min(start, span.start);
        end = Math.max(end, span.end);
      }
    }
    if (spans.size === before) break;
  }
  if (right <= left || seconds(left) > start || seconds(right) < end || seconds(right) > duration)
    return review("The frame grid would truncate protected material.");
  const range = { start: seconds(left), end: seconds(right), startTime: time(left), durationTime: time(right - left) };
  const excluded = [{ start: 0, end: range.start, reason: "Before the observed action and retained context" },
    { start: range.end, end: duration, reason: "After the observed action and retained context" }].filter(r => r.end > r.start);
  return { status: "proposed" as const, reviewRequired: true, range, firstFrame: left, endFrameExclusive: right, frameDuration: frame,
    handles: { before: protectedAction.start - range.start, after: range.end - protectedAction.end },
    protected: { action: protectedAction, speech: [...spans] }, quality, excluded,
    uncertainty: [...(speech ? [] : ["Speech coverage unavailable. Listen before accepting boundaries."]),
      "Sampled descriptions can miss action edges. Check adjoining frames and intentional holds."] };
}
