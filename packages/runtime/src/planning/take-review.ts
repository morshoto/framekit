import type { SpeechEvidencePolicy } from "./speech-evidence.js";
import type { PausePolicy } from "./pause-policy.js";
import { createHash } from "node:crypto";
import type { MappedSpeechWord, SpeechOccurrenceMapping } from "../domain/media.js";
import type { ContextRevision, RationalTime, TimeRange } from "../domain/primitives.js";
import { DEFAULT_FILLER_CONFIDENCE_THRESHOLD, DEFAULT_FILLER_VOCABULARY, FillerDetector } from "../speech/filler-detector.js";
import { addRationalTimes, subtractRationalTimes } from "../timeline/rational-time.js";
import { corroboratesWord, refineSpeechCut, type SpeechCutPolicy } from "./speech-cut-refinement.js";

type Action = "keep-all" | "reject" | "retain-first" | "retain-second" | "remove-filler";
type Kind = "filler" | "false-start" | "correction" | "repetition" | "retake";
type Span = { transcript: string; words: string[]; sourceRange: TimeRange; sequenceRange: TimeRange };
type Interval = [number, number]; // Half-open word indices, local to the mapped occurrence.
type Match = { kind: Kind; first: Interval; second?: Interval; marker?: number };
type Removal = { startTime: RationalTime; durationTime: RationalTime; rationale: string; intent: "semantic" };

export interface TakeReviewRequest extends SpeechEvidencePolicy { pacing?: PausePolicy; selection?: { groupId: string; action: Action } }
export interface TakeReviewGroup {
  id: string;
  kind: Kind;
  sourceDigest: string;
  occurrenceId: string;
  range: TimeRange;
  revision: ContextRevision;
  first: Span;
  second?: Span;
  marker?: Span;
  confidence: number;
  reasons: string[];
  actions: Action[];
  context: Span;
  alternatives: { action: Action; retainedTranscript: string; removed: Span }[];
  proposedRetention: "first" | "second" | "all" | "without-filler";
  selected?: Action;
  overlapping: { kind: Kind; first: Span; second?: Span }[];
}

export const normalizeTakeWord = (text: string) => text.normalize("NFKC").toLowerCase().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
const terminal = (text: string) => /[.!?。！？]["'”’」』)]*$/u.test(text);
const interrupted = (text: string) => /(?:\.{2,}|…|[-—])["'”’」』)]*$/u.test(text);
const fillerJa = /^(?:えっと|ええと|えーと|あのー|えー)$/u;
const marker = /^(?:sorry|rather|いや|訂正|ごめん|失礼)$/u;
const retake = /^(?:retake|撮り直し|やり直し)$/u;
const fact = /[\p{N}年月日時円万億昨日明日]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|version|million|billion|percent|dollars?|today|yesterday|tomorrow)\b/iu;

function findMatches(mapping: SpeechOccurrenceMapping, words: MappedSpeechWord[], evidence: string) {
  const raw = words.map(entry => entry.word.text.trim());
  const keys = raw.map(normalizeTakeWord);
  const matches: Match[] = [];
  const detector = new FillerDetector({vocabulary: [...DEFAULT_FILLER_VOCABULARY, ...raw.filter(text => fillerJa.test(normalizeTakeWord(text)))]});
  const fillers = detector.detect({previewId:evidence,revisionId:mapping.revision.id,analysis:{words:words.map(w=>w.word)},
    targetRange:mapping.sequenceRange,occurrence:mapping});
  const starts = new Set(fillers.map(f=>f.word.start));
  const phraseEnd = (start: number) => {
    let end = start + 1;
    while (end < words.length && end - start < 12 && !terminal(raw[end-1]!)) end++;
    return end;
  };
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (starts.has(words[i]!.word.start)) matches.push({kind:"filler",first:[i,i+1]});
    if (!key) continue;
    const reversal = key === "no" && i > 0 && /[,，]$/u.test(raw[i-1]!);
    if (i > 0 && i+1 < keys.length && (marker.test(key) || reversal || retake.test(key))) {
      let start = i-1;
      while (start > 0 && i - start < 12 && !terminal(raw[start-1]!)) start--;
      matches.push({kind:retake.test(key) ? "retake" : "correction",first:[start,i],marker:i,second:[i+1,phraseEnd(i+1)]});
    }
    // Bound the repeated prefix and require a visible interruption for a restart.
    for (let n = Math.min(10,Math.floor((words.length-i)/2)); n >= 1; n--) {
      if (!keys.slice(i,i+n).every((word,j) => word && (word === keys[i+n+j]
        || (j === n-1 && /[-—]$/u.test(raw[i+j]!) && keys[i+n+j]!.startsWith(word))))) continue;
      if (i > 0 && keys[i-1] === keys[i+n-1] && !terminal(raw[i-1]!)) continue;
      const restart = interrupted(raw[i+n-1]!);
      const secondEnd = restart ? Math.max(i+n+n,phraseEnd(i+n)) : i+n+n;
      matches.push({kind:restart ? "false-start" : "repetition",first:[i,i+n],second:[i+n,secondEnd]});
      break;
    }
  }
  return matches;
}

/** Build comparisons only. A selected alternative can supply one candidate to
 * the existing boundary, coverage and approval checks. No word is edited here. */
export function compareTakes(mapping: SpeechOccurrenceMapping, sourceDigest: string, evidence: string, request: TakeReviewRequest,
  protectedSource: TimeRange[], edges: SpeechCutPolicy, hasConflict = false) {
  const words = [...mapping.words].sort((a,b) => a.sourceRange.start-b.sourceRange.start);
  // Keep nested speech protected until its own matching delimiter closes.
  // A mismatched inner close cannot release a surrounding quotation.
  const pairs = new Map([["「","」"],["『","』"],["“","”"],["‘","’"],["«","»"],["‹","›"]]);
  const closers: string[] = [];
  const lastSingleClose = new Map<string, number>();
  const quoted: boolean[] = [];
  for (const {word} of words) {
    let protect = closers.length > 0;
    const chars = [...word.text.trim()];
    for (const [i,ch] of chars.entries()) {
      const closing = pairs.get(ch);
      if (closing) {
        closers.push(closing);
        protect = true;
        continue;
      }
      if (!/["'’”」』»›]/u.test(ch)) continue;
      const before = /[\p{L}\p{N}]/u.test(chars[i-1] ?? "");
      const after = /[\p{L}\p{N}]/u.test(chars[i+1] ?? "");
      if ((ch==="'" || ch==="’") && before && after) continue; // It's, we’re
      protect = true;
      const straight = ch==='"' || ch==="'";
      if (straight && !before && after) closers.push(ch);
      else if (closers.at(-1)===ch) {
        closers.pop();
        if (ch==="'" || ch==="’") lastSingleClose.set(ch,quoted.length);
      } else if (lastSingleClose.has(ch) && !after && (i > 0 || !straight)) {
        // In ‘the editors’ um choice.’ the first close might be a possessive.
        // Protect the disputed span, then resume at the next unquoted word.
        quoted.fill(true,lastSingleClose.get(ch));
        lastSingleClose.delete(ch);
      } else if (straight && !before) closers.push(ch);
    }
    quoted.push(protect);
  }
  const transcript = (tokens: string[]) => tokens.join(tokens.some(token =>
    /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(token)) ? "" : " ");
  const span = ([first,end]: Interval): Span => {
    const tokens = words.slice(first,end).map(item=>item.word.text);
    return { transcript:transcript(tokens),words:tokens,
      sourceRange:{start:words[first]!.sourceRange.start,end:words[end-1]!.sourceRange.end},
      sequenceRange:{start:words[first]!.sequenceRange.start,end:words[end-1]!.sequenceRange.end} };
  };
  const bounds = (item: Match) => (item.second ?? item.first)[1];
  const matches = findMatches(mapping,words,evidence).sort((a,b)=>a.first[0]-b.first[0] || bounds(b)-bounds(a));
  const groups: TakeReviewGroup[] = [];
  let proposal: Removal | undefined;
  for (let i = 0; i < matches.length;) {
    if (groups.length >= 100) throw new Error("TAKE_REVIEW_LIMIT: narrow the occurrence to at most 100 comparisons.");
    const match = matches[i++]!;
    const start = match.first[0];
    let end = bounds(match);
    const overlapping: TakeReviewGroup["overlapping"] = [];
    while (i < matches.length && matches[i]!.first[0] < end) {
      const other = matches[i++]!;
      end = Math.max(end,bounds(other));
      overlapping.push({kind:other.kind,first:span(other.first),...(other.second ? {second:span(other.second)} : {})});
    }
    const first = span(match.first), second = match.second && span(match.second);
    const all = span([start,end]);
    const confidence = words.slice(start,end).reduce((min,w)=>Math.min(min,w.word.confidence),1);
    const reasons: string[] = [];
    if (words.slice(start,end).some(({word},offset) => interrupted(word.text.trim())
      && !(match.kind === "false-start" && start + offset === match.first[1] - 1))) {
      reasons.push("An interruption in the comparison has no matching restart. Keep both takes for review.");
    }
    if (hasConflict) reasons.push("Review the conflicting transcript and speech timing before removing a take.");
    const identity = {sourceDigest,occurrenceId:mapping.occurrenceId,range:all.sequenceRange,revision:structuredClone(mapping.revision),kind:match.kind,first,
      ...(second ? {second} : {}), ...(match.marker !== undefined ? {marker:span([match.marker,match.marker+1])} : {}),overlapping};
    const id = "sha256:" + createHash("sha256").update(JSON.stringify({identity,evidence,edges})).digest("hex");
    if ((match.kind === "retake" && start > 0 && !terminal(words[start-1]!.word.text.trim()))
      || ((match.kind === "retake" || match.kind === "false-start") && match.second
        && match.second[1] < words.length && !terminal(words[match.second[1]-1]!.word.text.trim()))) {
      reasons.push("The bounded comparison is incomplete. Review the complete phrases before selecting a take.");
    }
    if (overlapping.length) reasons.push("Overlapping observations must be reviewed together.");
    if (match.kind === "correction") reasons.push("A correction cue changes the meaning. Confirm the intended statement.");
    if (match.kind === "repetition") reasons.push("Repetition may be deliberate emphasis.");
    if (!words.slice(start,end).every(word => corroboratesWord(mapping,word))) {
      reasons.push("VAD or word evidence is weak or conflicts within the proposed takes.");
    }
    if (confidence < DEFAULT_FILLER_CONFIDENCE_THRESHOLD) reasons.push("Recognition confidence is below the filler review threshold.");
    if (quoted.slice(start,end).some(Boolean)) reasons.push("Keep quoted speech.");
    if (match.kind === "false-start" && (first.words.length === 1 || !second || first.words.length >= second.words.length)) {
      reasons.push("A short or complete repetition may be emphasis.");
    }
    if (fact.test(all.transcript)) reasons.push("Keep possible dates, numbers or key facts.");
    if (match.kind === "retake" && (!second || first.transcript.normalize("NFKC").trim() !== second.transcript.normalize("NFKC").trim())) {
      reasons.push("The takes differ in wording or punctuation. Compare their meaning first.");
    }
    if (match.kind === "filler" && !fillerJa.test(normalizeTakeWord(first.transcript))
      && !DEFAULT_FILLER_VOCABULARY.some(token=>token === normalizeTakeWord(first.transcript))) {
      reasons.push("The analyzer label alone cannot establish a filler.");
    }
    if ([...protectedSource,...(mapping.protectedSegments ?? []).map(s=>s.sourceRange)]
      .some(range => range.start < all.sourceRange.end && all.sourceRange.start < range.end)) reasons.push("Protected content or required coverage.");
    const contextStart = Math.max(0,start-1);
    const context = span([contextStart,Math.min(words.length,end+1)]);
    const alternatives: TakeReviewGroup["alternatives"] = [];
    const actions: Action[] = ["keep-all","reject"];
    const add = (action: Action, remove: Interval) => {
      const a = words[remove[0]]!.frameAlignedRange, b = words[remove[1]-1]!.frameAlignedRange;
      const startTime = a.startTime!;
      const durationTime = subtractRationalTimes(addRationalTimes(b.startTime!,b.durationTime!),startTime);
      const checked = refineSpeechCut(mapping,{start:a.start,end:b.end,startTime,durationTime},"semantic",edges);
      if (!checked.adjusted || checked.affectedWords.filter(w=>w.disposition==="requested-removal").length !== remove[1]-remove[0]) {
        reasons.push(checked.adjusted ? "The requested span would remove extra speech." : checked.reason);
        return;
      }
      const kept = context.words.filter((_,i) => contextStart+i < remove[0] || contextStart+i >= remove[1]);
      alternatives.push({action,retainedTranscript:transcript(kept),removed:span(remove)});
      actions.push(action);
      if (request.selection?.groupId === id && request.selection.action === action) {
        proposal = { startTime,durationTime,intent:"semantic",rationale:"Explicit take selection: " + action + ". Review the complete speech before approval." };
      }
    };
    if (!reasons.length) {
      if (match.kind === "filler") add("remove-filler",match.first);
      if (match.kind === "false-start") add("retain-second",match.first);
      if (match.kind === "retake") {
        add("retain-first",[match.marker!,end]);
        add("retain-second",[start,match.marker!+1]);
      }
    }
    const selected = request.selection?.groupId === id ? request.selection.action : undefined;
    if (selected !== undefined && !actions.includes(selected)) throw new Error("TAKE_SELECTION_INVALID: that alternative is unavailable.");
    groups.push({...identity,id,confidence,reasons,actions,context,alternatives,...(selected ? {selected} : {}),
      proposedRetention:actions.includes("retain-second") ? "second" : actions.includes("remove-filler") ? "without-filler"
        : actions.includes("retain-first") ? "first" : "all"});
  }
  if (request.selection !== undefined && !groups.some(g=>g.selected)) throw new Error("TAKE_SELECTION_STALE: review the current group and its alternatives.");
  const compared = new Set(groups.filter(g=>g.kind==="false-start").map(g=>g.first.sourceRange.end));
  const unresolvedInterruptions = words.flatMap(({word:{text,start,end}},wordIndex) =>
    interrupted(text.trim()) && !compared.has(end) ? [{wordIndex,sourceRange:{start,end}}] : []);
  return {groups,proposal,unresolvedInterruptions};
}
