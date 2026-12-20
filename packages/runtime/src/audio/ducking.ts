import type { TimelineIr, TimelineIrOccurrence } from "../timeline/editing-session.js";
import type { RationalTime } from "../domain/primitives.js";

export interface MusicDucking {
  narrationId: string;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
  reductionDb: number;
}

/** All envelope times are relative to the trimmed music occurrence. */
export function duckingEnvelope(settings: MusicDucking, bedStart: number, voiceStart: number, voiceDuration: number, bedDuration: number) {
  if (!settings || typeof settings.narrationId !== "string" || !settings.narrationId.trim()
    || ![settings.attackMs, settings.holdMs, settings.releaseMs].every(n => Number.isInteger(n) && n >= 0 && n <= 5000)
    || settings.attackMs < 1 || settings.releaseMs < 1
    || !Number.isFinite(settings.reductionDb) || settings.reductionDb <= 0 || settings.reductionDb > 60
    || ![bedStart, voiceStart, voiceDuration, bedDuration].every(Number.isFinite) || voiceDuration <= 0) {
    throw new Error("DUCKING_INVALID: require a bounded attenuation and positive attack and release");
  }
  const down = voiceStart - bedStart;
  const up = down + voiceDuration + settings.holdMs / 1000;
  const start = down - settings.attackMs / 1000;
  const end = up + settings.releaseMs / 1000;
  if (start < -1e-8 || end > bedDuration + 1e-8) throw new Error("DUCKING_INVALID: insufficient music handles for the complete envelope");
  return { start, down, up, end, reductionDb: settings.reductionDb };
}

/** Resolve the cue from the same revision as the reviewed music placement. */
export function resolveDucking(timeline: TimelineIr, bed: TimelineIrOccurrence) {
  const cue = bed.ducking;
  const voice = timeline.sequence.occurrences.find(o => o.id === cue?.narrationId);
  if (!cue || !voice || voice.role !== "audio" || bed.role !== "music"
    || [bed, voice].some(o => o.enabled === false || o.track <= 0 || o.attachedTo || !timeline.resources.some(r =>
      r.id === o.mediaId && r.sourceKind === "local-file" && r.sourceDigest && r.mediaKind === "audio"))) {
    throw new Error("DUCKING_INVALID: registered music and narration occurrences are required");
  }
  const seconds = (t: RationalTime) => Number(t.value) / Number(t.timescale);
  return duckingEnvelope(cue, seconds(bed.startTime), seconds(voice.startTime), seconds(voice.durationTime), seconds(bed.durationTime));
}
