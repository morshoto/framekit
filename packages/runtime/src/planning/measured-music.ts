import type { MediaSourceIdentity } from "../domain/media.js";
import type { Clip } from "../domain/project.js";
import type { TimeRange } from "../domain/primitives.js";

export interface MusicLevelRequest {
  source: MediaSourceIdentity;
  role: "dialogue" | "music";
  start: number;
  duration: number;
  /** Speech windows relative to the decoded segment. Peak covers the full segment. */
  windows: TimeRange[];
  /** Pause checks must not hide speech through stereo cancellation. */
  preserveChannels?: boolean;
}
export interface MusicLevelReader {
  (input: MusicLevelRequest): Promise<{ rms: number; peak: number; channels: 1 | 2 } | undefined>;
  /** Probe digest-bound source streams. An audio track with silent PCM still counts as audio. */
  verifyVisualOnly?(source: MediaSourceIdentity, signal: AbortSignal): Promise<boolean>;
}

interface GainRequest {
  media: MediaSourceIdentity[];
  clips: Clip[];
  music: MediaSourceIdentity;
  placement: TimeRange;
  overlap?: { occurrenceId: string; coverage: "complete" | "unknown"; ranges: readonly TimeRange[] };
  targetDifferenceDb: number;
}

const db = (amplitude: number) => 20 * Math.log10(amplitude);
const amplitude = (decibels: number) => 10 ** (decibels / 20);
const seconds = (ranges: TimeRange[]) => ranges.reduce((sum, range) => sum + range.end - range.start, 0);
const unavailable = (reason: string) => ({ status: "unavailable" as const, reason, confidence: "none" as const, recommendedGainDb: undefined });
const ceiling = amplitude(-3);
export type MusicGainRecommendation = Awaited<ReturnType<typeof recommendMusicGain>>;

// Approved execution repeats this check under the project writer lock. Share
// one budget across all sources, including both file digests around each probe.
async function verifyOverlays(sources: Iterable<MediaSourceIdentity>, read: MusicLevelReader): Promise<boolean> {
  if (!read.verifyVisualOnly) return false;
  const controller = new AbortController();
  const deadline = performance.now() + 1_000;
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, 1_000);
  });
  try {
    for (const source of sources) {
      const verified = await Promise.race([read.verifyVisualOnly(source, controller.signal), expired]);
      if (verified !== true || controller.signal.aborted || performance.now() >= deadline) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer!);
  }
}

/** Conservative linear sum for correlated beds (including repeated sources).
 * VAD estimates speech activity, not isolation of the dialogue stem. */
export async function recommendMusicGain(input: GainRequest, read?: MusicLevelReader) {
  const { overlap, placement, targetDifferenceDb } = input;
  if (!read) return unavailable("Local audio decoder unavailable.");
  if (!overlap || overlap.coverage !== "complete") return unavailable("Complete pinned VAD coverage of the placement is required.");
  if (!Number.isFinite(targetDifferenceDb) || targetDifferenceDb < 6 || targetDifferenceDb > 30) return unavailable("Target difference must be 6–30 dB.");
  const duration = placement.end - placement.start;
  if (!(duration > 0 && duration <= 60)) return unavailable("Measure one placement of at most 60 seconds.");
  const windows: TimeRange[] = [];
  for (const range of [...overlap.ranges].sort((a, b) => a.start - b.start)) {
    if (!(range.start >= placement.start && range.end <= placement.end && range.end > range.start)) return unavailable("Invalid speech overlap.");
    const last = windows.at(-1);
    if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
    else windows.push({ start: range.start, end: range.end });
  }
  const overlapSeconds = seconds(windows);
  if (overlapSeconds < 0.5) return unavailable("At least 0.5 seconds of speech overlap is required.");
  const overlapping = input.clips.filter((clip) => clip.enabled !== false && clip.role !== "title"
    && clip.start < placement.end && clip.start + clip.duration > placement.start);
  const dialogue = overlapping.find((clip) => clip.id === overlap.occurrenceId);
  const active = overlapping.filter((clip) => clip === dialogue || clip.role === "music");
  if (!dialogue || active.length > 9 || dialogue.role === "music" || dialogue.start > placement.start || dialogue.start + dialogue.duration < placement.end
    || overlapping.some((clip) => clip.fadeIn || clip.fadeOut || clip.noiseReductionDb || !Number.isFinite(clip.gainDb ?? 0))) {
    return unavailable("Measure one enabled dialogue occurrence and up to eight static music beds.");
  }
  const overlays = new Map<string, MediaSourceIdentity>();
  for (const clip of overlapping) {
    if (clip === dialogue || clip.role === "music") continue;
    const sources = input.media.filter((item) => item.mediaId === clip.mediaId);
    const source = sources[0];
    if (dialogue.track !== 0 || clip.role !== "video" || !Number.isInteger(clip.track) || clip.track <= 0 || clip.attachedTo !== dialogue.id
      || clip.gainDb !== undefined || clip.nativeAudioRole !== undefined || clip.fadeIn !== undefined || clip.fadeOut !== undefined
      || sources.length !== 1 || !source?.sourceDigest || source.mediaKind === "audio") {
      return unavailable("Another overlapping source may contain audio. Verify that every overlay has only a video stream.");
    }
    overlays.set(source.mediaId, source);
  }
  if (overlays.size && !await verifyOverlays(overlays.values(), read)) {
    return unavailable("Could not verify all overlays as video-only within one second.");
  }
  const measure = async (role: MusicLevelRequest["role"], source: MediaSourceIdentity | undefined, clip?: Clip) => {
    if (!source?.sourceDigest || input.media.filter((item) => item.mediaId === source.mediaId).length !== 1) return;
    const start = clip ? Math.max(placement.start, clip.start) : placement.start;
    const end = clip ? Math.min(placement.end, clip.start + clip.duration) : placement.end;
    const localWindows = windows.filter((range) => range.start < end && range.end > start)
      .map((range) => ({ start: Math.max(range.start, start) - start, end: Math.min(range.end, end) - start }));
    const sourceStart = clip ? (clip.sourceStart ?? 0) + (start - clip.start) : 0;
    const level = await read({ source, role, start: sourceStart, duration: end - start, windows: localWindows });
    if (!level || !Number.isFinite(level.rms) || !Number.isFinite(level.peak) || level.rms < 0 || level.peak < level.rms) return;
    const gain = amplitude(clip?.gainDb ?? 0);
    return { rms: level.rms * gain * Math.sqrt(seconds(localWindows) / overlapSeconds), peak: level.peak * gain,
      channels: level.channels, sourceStart, sourceDigest: source.sourceDigest };
  };
  const sourceFor = (clip: Clip) => input.media.find((source) => source.mediaId === clip.mediaId);
  const voice = await measure("dialogue", sourceFor(dialogue), dialogue);
  if (!voice) return unavailable("Could not decode the verified dialogue range.");
  if (voice.rms < amplitude(-55)) return unavailable("Dialogue is silent or too quiet for a reliable estimate.");
  const bed = await measure("music", input.music);
  if (!bed) return unavailable("Could not decode the verified music range.");
  if (bed.rms < amplitude(-65)) return unavailable("Music is silent or too quiet over speech.");
  // Both inputs are measured in the renderer’s mono output layout.
  const existingBeds = [];
  let availableRms = voice.rms * amplitude(-targetDifferenceDb);
  let existingPeak = voice.peak;
  for (const clip of active) {
    if (clip === dialogue) continue;
    const level = await measure("music", sourceFor(clip), clip);
    if (!level) return unavailable("Could not decode an overlapping music occurrence.");
    availableRms -= level.rms;
    existingPeak += level.peak;
    existingBeds.push({ occurrenceId: clip.id, sourceDigest: level.sourceDigest, sourceStart: level.sourceStart,
      gainDb: clip.gainDb ?? 0, rmsDbfs: level.rms ? db(level.rms) : null });
  }
  if (availableRms <= 0) return unavailable("Existing music already uses the dialogue level budget.");
  const peakBudget = ceiling - existingPeak;
  if (peakBudget <= 0) return unavailable("Peak risk: existing audio exhausts the 3 dB headroom.");
  const targetGain = db(availableRms / bed.rms);
  const peakGain = db(peakBudget / bed.peak);
  const recommendedGainDb = Math.floor(Math.min(0, targetGain + 1e-10, peakGain) * 10) / 10;
  if (!Number.isFinite(recommendedGainDb) || recommendedGainDb < -60) return unavailable("Peak or dialogue protection requires gain below -60 dB.");
  const limited = peakGain < Math.min(0, targetGain);
  return {
    status: "measured" as const, confidence: overlapSeconds < 2 || existingBeds.length ? "low" as const : "moderate" as const,
    reason: limited ? "Limited by peak headroom." : targetGain > 0 ? "Capped at unity, no boost." : "Targets dialogue separation over VAD speech.",
    method: "speech-window-rms" as const, targetDifferenceDb, overlapSeconds, dialogueDbfs: db(voice.rms), musicDbfs: db(bed.rms),
    dialoguePeakDbfs: db(voice.peak), musicPeakDbfs: db(bed.peak), dialogueChannels: voice.channels, existingBeds,
    recommendedGainDb, headroomDb: -db(existingPeak + bed.peak * amplitude(recommendedGainDb)),
    peakGainLimitDb: Math.min(0, peakGain),
  };
}
