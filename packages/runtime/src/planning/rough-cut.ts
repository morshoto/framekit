import type {
  RoughCutSpeechEvidence,
  MediaIndexEntry,
  RoughCutPlan,
  RoughCutPlanRequest,
  RoughCutShot,
  SpeechSegment,
  SpeechWord,
} from "../domain/media.js";
import { parseRational } from "../timeline/rational-time.js";
import { mergeRanges } from "./usable-ranges.js";
import { sameMediaSourceIdentity } from "../domain/media.js";
import type { ContextRevision, TimeRange } from "../domain/primitives.js";

const DEFAULT_MAX_SHOTS = 50;

export function planRoughCut(
  entries: MediaIndexEntry[],
  revision: ContextRevision,
  request: RoughCutPlanRequest,
  counts = { inputCount: entries.length, indexedCount: entries.length, stale: 0, noMatch: 0 },
): RoughCutPlan {
  const maxShots = request.maxShots ?? DEFAULT_MAX_SHOTS;
  if (!Number.isInteger(maxShots) || maxShots <= 0) {
    throw new Error("INVALID_ROUGH_CUT_REQUEST: maxShots must be a positive integer");
  }

  const rejected = { audioOnly: entries.filter(e => e.sourceIdentity.mediaKind === "audio").length,
    retrievalOnly: 0, noRange: 0, duplicate: 0, noMatch: counts.noMatch, stale: counts.stale };
  const candidates = entries
    .filter((entry) => entry.sourceIdentity.mediaKind !== "audio")
    .flatMap((entry) => candidatesForEntry(entry, request, rejected))
    .sort((left, right) => {
      if (left.queryMatches !== right.queryMatches) return right.queryMatches - left.queryMatches;
      if (Boolean(left.visualEvidence) !== Boolean(right.visualEvidence) && (left.queryMatches || request.scene || request.subject)) {
        return left.visualEvidence ? -1 : 1;
      }
      if (left.visualEvidence && right.visualEvidence && (left.queryMatches || request.scene || request.subject)) {
        const difference = (right.visualEvidence.confidence ?? -1) - (left.visualEvidence.confidence ?? -1);
        if (difference) return difference;
      }
      const mediaOrder = left.entry.sourceIdentity.mediaId.localeCompare(right.entry.sourceIdentity.mediaId);
      if (mediaOrder !== 0) return mediaOrder;
      if (left.range.start !== right.range.start) return left.range.start - right.range.start;
      return left.range.end - right.range.end
        || (left.visualEvidence?.id ?? "").localeCompare(right.visualEvidence?.id ?? "");
    });
  const shots = candidates.slice(0, maxShots).map(({ entry, range, evidence, visualEvidence }, index) =>
    shotFor(entry, range, request, index + 1, evidence, visualEvidence));
  const actions = [...new Set([...tokenize(request.query), request.scene, request.subject].filter((x): x is string => !!x?.trim()))];
  const missingActions = actions.filter(action => !candidates.some(c =>
    (c.visualEvidence && (action === request.scene || action === request.subject)) ||
    c.visualEvidence?.label?.toLowerCase().includes(action.toLowerCase())
    || c.evidence?.transcript.toLowerCase().includes(action.toLowerCase())));
  const excludedAudioMediaIds = entries
    .filter((entry) => entry.sourceIdentity.mediaKind === "audio" && entry.semantic.usableRanges.length > 0)
    .map((entry) => entry.sourceIdentity.mediaId);
  const warnings = excludedAudioMediaIds.length > 0
    ? [`Excluded audio-only media from rough-cut shot candidates: ${excludedAudioMediaIds.join(", ")}`]
    : entries.length > 0 && candidates.length === 0
      ? ["No matching media has an explicitly analyzed usable speech or usable range"]
      : [];

  return {
    planner: { id: "framekit.rough-cut", version: 1 },
    revision: structuredClone(revision),
    query: structuredClone(request),
    candidateDiagnostics: { inputCount: counts.inputCount, indexedCount: counts.indexedCount, filteredCount: entries.length,
      candidateCount: candidates.length, rejected, missingActions },
    shots,
    warnings,
  };
}

interface RoughCutCandidate {
  entry: MediaIndexEntry;
  range: RoughCutShot["range"];
  evidence?: RoughCutSpeechEvidence;
  visualEvidence?: RoughCutShot["visualEvidence"];
  queryMatches: number;
}

type Rejections = NonNullable<RoughCutPlan["candidateDiagnostics"]>["rejected"];

function candidatesForEntry(entry: MediaIndexEntry, request: RoughCutPlanRequest, rejected: Rejections): RoughCutCandidate[] {
  const terms = tokenize(request.query);
  const semantic = entry.semantic;
  const content = [semantic.transcript, ...[semantic.subjects, semantic.scenes, semantic.environments,
    semantic.timeOfDay, semantic.moods].flat().map(tag => tag.value)];
  if (terms.length && !content.some(value => terms.some(term => value?.toLowerCase().includes(term)))) {
    rejected.retrievalOnly++;
    return [];
  }
  const visualIntent = request.scene || request.subject || request.motion || request.capabilities?.includes("visual");
  const visual = visualCandidates(entry, request, terms, rejected);
  if (visual.length && (visualIntent || terms.length)) return visual;
  // A timed visual query stays visual even when its only matching shot was clipped out.
  if (entry.visual && terms.length && [...entry.visual.scenes, ...entry.visual.subjects].some(item =>
    item.start !== undefined && item.end !== undefined && terms.some(term => item.label?.toLowerCase().includes(term)))) {
    return [];
  }
  if (!visualIntent) {
    const speech = speechCandidatesForEntry(entry, request);
    if (speech.length) return speech;
  }
  if (visual.length || entry.visual?.scenes.length || entry.visual?.subjects.some(item => item.start !== undefined && item.end !== undefined)) {
    return visual;
  }
  const fallback = semantic.usableRanges.flatMap(range => {
    const clipped = intersect(range, range, entry.sourceIdentity.duration, request.range);
    return clipped ? [{ entry, range: clipped, queryMatches: 0 }] : [];
  });
  if (!fallback.length) rejected.noRange++;
  return fallback;
}

function intersect(item: TimeRange, bound: TimeRange, duration?: number, requested?: TimeRange): TimeRange | undefined {
  const start = Math.max(0, item.start, bound.start, requested?.start ?? 0);
  const end = Math.min(item.end, bound.end, duration ?? Infinity, requested?.end ?? Infinity);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
  for (const clock of [item, bound, requested]) {
    if (!clock?.startTime || !clock.durationTime) continue;
    if (!consistentClock(clock)) return;
    if (clock.start === start && clock.end === end) {
      return { start, end, startTime: clock.startTime, durationTime: clock.durationTime };
    }
    // Keep the original source clock when both cut points fall on its ticks.
    const timescale = clock.startTime.timescale;
    const scale = Number(timescale);
    const first = Math.round(start * scale);
    const last = Math.round(end * scale);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first / scale === start && last / scale === end) {
      return { start, end, startTime: { value: String(first), timescale },
        durationTime: { value: String(last - first), timescale } };
    }
  }
  return { start, end };
}

function consistentClock(range: Partial<TimeRange>): boolean {
  if (range.startTime === undefined && range.durationTime === undefined) return true;
  if (!range.startTime || !range.durationTime || range.start === undefined || range.end === undefined) return false;
  try {
    const start = parseRational(range.startTime, "INVALID_VISUAL_CLOCK");
    const duration = parseRational(range.durationTime, "INVALID_VISUAL_CLOCK");
    return start.value >= 0n && duration.value > 0n
      && Math.abs(Number(start.value) / Number(start.timescale) - range.start) < 1e-9
      && Math.abs(Number(duration.value) / Number(duration.timescale) - (range.end - range.start)) < 1e-9;
  } catch {
    return false;
  }
}

function validObservation(item: Partial<TimeRange> & { confidence?: number }): boolean {
  return item.start !== undefined && item.end !== undefined && item.end > item.start
    && Number.isFinite(item.start) && Number.isFinite(item.end) && consistentClock(item)
    && (item.confidence === undefined || (Number.isFinite(item.confidence) && item.confidence >= 0 && item.confidence <= 1));
}

function visualCandidates(entry: MediaIndexEntry, request: RoughCutPlanRequest, terms: string[], rejected: Rejections) {
  if (!entry.visual) return [];
  const provenance = entry.analysis.find(record => record.capability === "visual" && record.status === "analyzed")?.provenance;
  if (!provenance || !sameMediaSourceIdentity(provenance.source, entry.sourceIdentity)) {
    rejected.stale++;
    return [];
  }
  const unique = new Map<string, RoughCutCandidate>();
  const scene = request.scene?.trim().toLowerCase();
  const subject = request.subject?.trim().toLowerCase();
  // A combined filter requires both observations at the same source time.
  const scenes = scene && subject
    ? entry.visual.scenes.filter(item => validObservation(item) && item.label?.trim().toLowerCase() === scene)
    : undefined;
  const bounds = mergeRanges(entry.semantic.usableRanges.flatMap(bound => provenance.ranges.length
    ? provenance.ranges.flatMap(coverage => intersect(bound, coverage) ?? []) : [bound]));
  const authorized = scenes
    ? mergeRanges(bounds.flatMap(bound => scenes.flatMap(item => intersect(item, bound) ?? [])), { preserveAdjacent: true })
    : bounds;
  const observations = [
    ...entry.visual.scenes.map(item => ({ kind: "scene" as const, item })),
    ...entry.visual.subjects.map(item => ({ kind: "subject" as const, item })),
  ];
  for (const { kind, item } of observations) {
    const { start, end, confidence, id } = item;
    const label = item.label?.trim().toLowerCase();
    const matches = terms.filter(term => label?.includes(term));
    if ((scene && !subject && (kind !== "scene" || label !== scene))
      || (subject && (kind !== "subject" || label !== subject))
      || (terms.length && !matches.length)) {
      rejected.noMatch++;
      continue;
    }
    if (start === undefined || end === undefined || !validObservation(item)) {
      rejected.noRange++;
      continue;
    }
    const ranges = authorized.flatMap(bound =>
      intersect({ ...item, start, end }, bound, entry.sourceIdentity.duration, request.range) ?? []);
    if (!ranges.length) rejected.noRange++;
    for (const range of ranges) {
      const key = JSON.stringify([label, range.start, range.end]);
      const previous = unique.get(key)?.visualEvidence;
      if (previous) {
        rejected.duplicate++;
        const delta = (previous.confidence ?? -1) - (confidence ?? -1);
        if (delta > 0 || (delta === 0 && previous.id <= id)) continue;
      }
      unique.set(key, { entry, range, queryMatches: matches.length,
        visualEvidence: { kind, id, label: item.label, confidence: confidence ?? null, analyzer: provenance.analyzer } });
    }
  }
  return [...unique.values()];
}

function speechCandidatesForEntry(entry: MediaIndexEntry, request: RoughCutPlanRequest): RoughCutCandidate[] {
  const speech = entry.speech;
  if (!speech) return [];
  const speechSegments = speech.vadSegments?.filter((segment) => segment.kind === "speech") ?? [];
  const ranges: Array<{ range: { start: number; end: number }; vad?: SpeechSegment }> = speechSegments.length > 0
    ? speechSegments.map((segment) => ({ range: { start: segment.start, end: segment.end }, vad: segment }))
    : wordRanges(speech.words).map((range) => ({ range }));
  return ranges.flatMap(({ range, vad }) => clipToUsableRanges(entry, range, request.range).map((clipped) => {
    const words = speech.words.filter((word) => word.end > clipped.start && word.start < clipped.end);
    const transcript = words.filter((word) => word.filler !== true).map((word) => word.text).join(" ").trim();
    const queryMatches = queryMatchCount(request.query, words);
    const averageWordConfidence = words.length === 0
      ? 0
      : words.reduce((sum, word) => sum + word.confidence, 0) / words.length;
    return {
      entry,
      range: clipped,
      queryMatches,
      evidence: {
        kind: "speech" as const,
        transcript,
        wordCount: words.length,
        averageWordConfidence,
        ...(vad ? {
          vad: {
            kind: vad.kind,
            ...(vad.confidence !== undefined ? { confidence: vad.confidence } : {}),
          },
        } : {}),
        ...(entry.audio ? {
          audio: {
            ...(Number.isFinite(entry.audio.integratedLufs) ? { integratedLufs: entry.audio.integratedLufs } : {}),
            ...(Number.isFinite(entry.audio.truePeakDb) ? { truePeakDb: entry.audio.truePeakDb } : {}),
            ...(Number.isFinite(entry.audio.silenceMs) ? { silenceMs: entry.audio.silenceMs } : {}),
          },
        } : {}),
      },
    };
  }));
}

function wordRanges(words: SpeechWord[]): Array<{ start: number; end: number }> {
  const validWords = words
    .filter((word) => Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const word of validWords) {
    const current = ranges[ranges.length - 1];
    if (current && word.start - current.end <= 0.8) {
      current.end = Math.max(current.end, word.end);
    } else {
      ranges.push({ start: word.start, end: word.end });
    }
  }
  return ranges;
}

function clipToUsableRanges(entry: MediaIndexEntry, range: TimeRange, requested?: TimeRange): TimeRange[] {
  const bounds = entry.semantic.usableRanges.length > 0 ? entry.semantic.usableRanges : [range];
  return bounds.flatMap(bound => intersect(range, { start: bound.start, end: bound.end },
    entry.sourceIdentity.duration, requested) ?? []);
}

function queryMatchCount(query: string | undefined, words: SpeechWord[]): number {
  const terms = tokenize(query);
  if (terms.length === 0) return 0;
  const transcript = words.map((word) => word.text.toLowerCase());
  return terms.filter((term) => transcript.some((word) => word.includes(term))).length;
}

function tokenize(query: string | undefined): string[] {
  return query?.trim().toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
}

function shotFor(
  entry: MediaIndexEntry,
  range: RoughCutShot["range"],
  request: RoughCutPlanRequest,
  order: number,
  evidence?: RoughCutSpeechEvidence,
  visualEvidence?: RoughCutShot["visualEvidence"],
): RoughCutShot {
  const fallback = !evidence && !visualEvidence && entry.semantic.usableRanges.some(bound =>
    bound.start === 0 && bound.end === entry.sourceIdentity.duration);
  const matchedTerms = tokenize(request.query).filter(term =>
    (visualEvidence?.label ?? evidence?.transcript ?? "").toLowerCase().includes(term));
  const matchedProperties = fallback ? [] : [
    ...matchedTerms.map(term => `query:${term}`),
    ...(request.subject ? [`subject:${request.subject}`] : []),
    ...(request.scene ? [`scene:${request.scene}`] : []),
    ...(request.environment ? [`environment:${request.environment}`] : []),
    ...(request.timeOfDay ? [`timeOfDay:${request.timeOfDay}`] : []),
    ...(request.mood ? [`mood:${request.mood}`] : []),
    ...(request.motion ? [`motion:${request.motion}`] : []),
  ];
  const semanticAnnotations = [
    { query: request.subject, tags: entry.semantic.subjects },
    { query: request.scene, tags: entry.semantic.scenes },
    { query: request.environment, tags: entry.semantic.environments },
    { query: request.timeOfDay, tags: entry.semantic.timeOfDay },
    { query: request.mood, tags: entry.semantic.moods },
  ];
  const activeAnnotations = semanticAnnotations.filter(({ query }) => Boolean(query?.trim()));
  const confidenceTags = activeAnnotations.length > 0
    ? activeAnnotations.flatMap(({ query, tags }) => tags.filter((tag) => tag.value.toLowerCase() === query!.trim().toLowerCase()))
    : semanticAnnotations.flatMap(({ tags }) => tags);
  const confidence = Math.max(0, ...confidenceTags.map((tag) => tag.confidence));
  const speechConfidence = evidence?.averageWordConfidence ?? 0;
  const combinedConfidence = visualEvidence ? visualEvidence.confidence ?? 0
    : evidence ? speechConfidence : fallback ? 0 : confidence;
  const reason = matchedProperties.length > 0
    ? `matches ${matchedProperties.map((property) => {
      const [kind, ...value] = property.split(":");
      return `${kind} "${value.join(":")}"`;
    }).join(", ")}`
    : visualEvidence
      ? `contains a timed ${visualEvidence.kind} "${visualEvidence.label ?? visualEvidence.id}"`
    : evidence
      ? `contains speech "${evidence.transcript || "(no transcript text)"}" in a VAD speech interval`
      : "has an explicitly analyzed usable range";
  const speechDetails = evidence
    ? ` Speech evidence covers ${evidence.wordCount} word${evidence.wordCount === 1 ? "" : "s"} ("${evidence.transcript || "no transcript text"}") with average confidence ${evidence.averageWordConfidence.toFixed(2)}.`
    : "";
  return {
    order,
    sourceIdentity: structuredClone(entry.sourceIdentity),
    range: structuredClone(range),
    confidence: combinedConfidence,
    matchedProperties,
    rationale: `Selected ${entry.sourceIdentity.mediaId} because it ${reason}.${speechDetails}`,
    ...(visualEvidence ? { visualEvidence: structuredClone(visualEvidence) } : {}),
    ...(evidence ? { evidence } : {}),
  };
}
