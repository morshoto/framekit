import type { MediaSourceIdentity, SpeechOccurrenceMapping } from "../domain/media.js";
import type { TimeRange } from "../domain/primitives.js";
import type { Clip } from "../domain/project.js";
import { normalizeTakeWord } from "./take-review.js";
import { parseRational } from "../timeline/rational-time.js";
import type { MusicLevelReader } from "./measured-music.js";
import type { PausePolicy, PauseReview } from "./pause-policy.js";
import { checkQuietRange, refineSpeechCut, type SpeechCutPolicy, type SpeechCutRefinement } from "./speech-cut-refinement.js";

export interface PostEditPacing {
  kind: PauseReview["kind"] | "within-sentence";
  takeOnlyRange: TimeRange;
  retainedWords: [string, string];
  originalSeconds: number;
  targetPauseSeconds: number;
  removedSeconds: number;
  remainingSeconds: number;
  downstreamShiftSeconds: number;
  reason: string;
  reviewedMargins?: { range: TimeRange; acoustic: NonNullable<SpeechCutRefinement["acoustic"]> }[];
  quietRanges: { range: TimeRange; acoustic: NonNullable<SpeechCutRefinement["acoustic"]> }[];
}

/** The two handles become adjacent after the selected take disappears. Keep
 * them in original coordinates, so the approved operation deletes once. */
export async function paceSelectedTake(
  mapping: SpeechOccurrenceMapping, take: SpeechCutRefinement, policy: PausePolicy, edges: SpeechCutPolicy,
  source: MediaSourceIdentity, clips: readonly Clip[], read?: MusicLevelReader, reviewedWords = false,
) {
  const base = take.adjusted!;
  const words = [...mapping.words].sort((a,b)=>a.sequenceRange.start-b.sequenceRange.start);
  const left = words.filter(w=>w.frameAlignedRange.end <= base.start).at(-1);
  const right = words.find(w=>w.frameAlignedRange.start >= base.end);
  if (!left || !right) throw new Error("TAKE_SELECTION_INVALID: both retained speech edges are required.");
  const touches = (a: TimeRange,b: TimeRange) => a.start < b.end && b.start < a.end;
  if (policy.protectedRanges?.some(range=>touches(base,range))) {
    throw new Error("TAKE_SELECTION_INVALID: the selected removal overlaps a protected range.");
  }
  const handles = [{start:left.sequenceRange.end,end:base.start},{start:base.end,end:right.sequenceRange.start}];
  const overlaps = (range: TimeRange) => handles.some(h=>h.end>h.start && touches(h,range));
  const originalSeconds = handles.reduce((sum,h)=>sum+(h.end-h.start),0);
  const ending = left.word.text.trim().replace(/["'”’」』）)]+$/u,"").trimEnd();
  const sentence = /[。！？.!?]$/u.test(ending);
  const kind = sentence ? "sentence-break" : policy.includeHesitations ? "within-sentence" : "hesitation";
  const pacing: PostEditPacing = {
    kind, takeOnlyRange:base, retainedWords:[left.word.text,right.word.text],
    originalSeconds, targetPauseSeconds:policy.targetPauseSeconds, remainingSeconds:originalSeconds,
    removedSeconds:0, downstreamShiftSeconds:base.start-base.end, quietRanges:[], reason:"",
  };
  const keep = (kind: PostEditPacing["kind"],reason: string) => ({refinement:take,pacing:{...pacing,kind,reason}});
  if (policy.protectedRanges?.some(overlaps) || mapping.protectedSegments?.some(s=>overlaps(s.sequenceRange))
    || /[!！…—-]$|[.。]\s*[.。]$/u.test(ending)
    || normalizeTakeWord(left.word.text) === normalizeTakeWord(right.word.text)) {
    return keep("protected","Preserve the marked interval, emphasis or intentional break.");
  }
  if (clips.some(c=>c.enabled!==false && c.role==="music" && overlaps({start:c.start,end:c.start+c.duration}))) {
    return keep("music","Review music timing before shortening the join.");
  }
  const sounds = [...mapping.vadSegments!,...(mapping.silenceSegments??[])].filter(s=>overlaps(s.sequenceRange));
  if (sounds.some(s=>s.segment.kind==="breath")) return keep("breath","Keep the breath at the join.");
  // Count a small, reviewed detector overhang only as retained pause time.
  // Never delete the margin: refinement below still guards the full VAD.
  for (const sound of sounds.filter(s=>s.segment.kind==="speech")) {
    const range = sound.sequenceRange;
    const margin = touches(range,left.sequenceRange) ? {start:left.sequenceRange.end,end:range.end}
      : touches(range,right.sequenceRange) ? {start:range.start,end:right.sequenceRange.start} : undefined;
    if (!reviewedWords || !margin || margin.end-margin.start > 0.15 + 1e-9 || (sound.segment.confidence ?? 1) < 0.8) {
      return keep("possible-speech","Speech may extend past the transcript.");
    }
    const check = await checkQuietRange(margin,mapping,source,read);
    if (check.reason || !check.acoustic) return keep("possible-speech","Review the detected sound beyond the corrected word.");
    (pacing.reviewedMargins ??= []).push({range:margin,acoustic:check.acoustic});
  }
  if (sounds.some(s=>!["silence","speech"].includes(s.segment.kind) || (s.segment.confidence??1)<0.8)) {
    return keep("uncertain","The gap contains an uncertain sound.");
  }
  if (kind==="hesitation") return keep(kind,"Review this within-sentence hesitation before changing it.");
  if (originalSeconds+1e-9 < policy.minimumGapSeconds) return keep(kind,"The remaining pause is already short enough.");
  const frame = parseRational(mapping.sequenceFrameDuration,"PAUSE_POLICY_INVALID");
  const step = Number(frame.value)/Number(frame.timescale);
  const seconds = (n:number)=>Number(BigInt(n)*frame.value)/Number(frame.timescale);
  const time = (n:number)=>({value:String(BigInt(n)*frame.value),timescale:String(frame.timescale)});
  const first = Math.round(base.start/step), last = Math.round(base.end/step);
  const leftLimit = first - Math.round(left.frameAlignedRange.end/step) - edges.guardFrames;
  const rightLimit = Math.round(right.frameAlignedRange.start/step) - last - edges.guardFrames;
  const count = Math.floor((originalSeconds-policy.targetPauseSeconds)/step+1e-9);
  if (![first,last,leftLimit,rightLimit,count].every(Number.isSafeInteger)
    || Math.min(leftLimit,rightLimit)<0 || count>leftLimit+rightLimit) {
    return keep("uncertain","The target cannot fit both retained word guards.");
  }
  if (count<1) return keep(kind,"Already within one frame of the requested pause.");
  // Balance remaining room beside both words, including asymmetric handles.
  const fromLeft = Math.min(leftLimit,Math.max(0,count-rightLimit,Math.ceil((leftLimit-rightLimit+count)/2)));
  const start = first-fromLeft, end = last+count-fromLeft;
  const combined = {start:seconds(start),end:seconds(end),startTime:time(start),durationTime:time(end-start)};
  const refinement = refineSpeechCut(mapping,combined,"semantic",edges);
  const targets = (r:SpeechCutRefinement)=>r.affectedWords.filter(w=>w.disposition==="requested-removal").length;
  if (refinement.status!=="unchanged" || targets(refinement)!==targets(take)) {
    return keep("uncertain","The extra frames cannot be removed without changing the reviewed words or guards.");
  }
  const silence = [...(mapping.silenceSegments??[]),...mapping.vadSegments!.filter(s=>s.segment.kind==="silence")];
  for (const range of [{start:combined.start,end:base.start},{start:base.end,end:combined.end}]) {
    if (range.end<=range.start) continue;
    if (silence.length && !silence.some(s=>s.sequenceRange.start<=range.start && s.sequenceRange.end>=range.end)) {
      return keep("uncertain","Reported silence does not cover the additional frames.");
    }
    const check = await checkQuietRange(range,mapping,source,read);
    if (check.reason || !check.acoustic) return keep("uncertain",check.reason ?? "Missing quiet-gap evidence.");
    pacing.quietRanges.push({range,acoustic:check.acoustic});
  }
  return {refinement,pacing:{...pacing,removedSeconds:seconds(count),remainingSeconds:originalSeconds-seconds(count),
    downstreamShiftSeconds:combined.start-combined.end,reason:"Review the selected words and shortened pause together."}};
}
