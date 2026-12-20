import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { timelineIrDigest } from "@framekit/runtime";
import type { FramekitRenderAndVerifyResult, ProjectEditResult, RationalTime, TimelineIr } from "@framekit/runtime";
import type { HeadlessCreativeBriefService, CreativeBriefTarget } from "./creative-brief-service.js";
import type { HeadlessProjectWorkflow, HeadlessRenderRecord } from "./headless-projects.js";
import { planReviewFeedback, type ReviewFeedback } from "./review-feedback.js";

type Samples = { pixels: Uint8Array; pcm?: Float32Array; version: string };
type Decode = (path: string, fps: number, first: number, frames: number, signal: AbortSignal) => Promise<Samples>;
type Target = CreativeBriefTarget & { renderId: string };
type Mapping = {
  occurrenceId: string;
  mediaId: string;
  sourceDigest: string;
  startFrame: number;
  endFrame: number;
  sourceStartFrame: number;
};
type Finding = Mapping & {
  kind: string;
  confidence: "medium" | "high";
  observation: string;
  proposal: string;
  downstream: string;
  feedback?: ReviewFeedback;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const approvalKey = (timeline: TimelineIr) =>
  digest([timelineIrDigest(timeline), timeline.revision.id, timeline.revision.sequence, timeline.revision.timestamp]);
const stride = 32 * 18 * 3;
function difference(a: Samples, x: number, b: Samples, y: number) {
  let sum = 0;
  for (let j = 0; j < stride; j++) sum += Math.abs(a.pixels[x * stride + j]! - b.pixels[y * stride + j]!);
  return sum / stride;
}
function levels(samples: Samples, fps: number) {
  if (!samples.pcm) return;
  const pcm = samples.pcm;
  return Array.from({ length: samples.pixels.length / stride }, (_, i) => {
    const start = Math.round((16000 * i) / fps),
      end = Math.min(pcm.length, Math.round((16000 * (i + 1)) / fps));
    let energy = 0;
    for (let j = start; j < end; j++) energy += pcm[j]! ** 2;
    return Math.sqrt(energy / (end - start));
  });
}
function unavailable(message: string): never {
  throw new Error("RENDER_REVIEW_UNAVAILABLE: " + message);
}
function remember(map: Map<string, string>, key: string, value: string) {
  if (map.size >= 128) map.delete(map.keys().next().value!);
  map.set(key, value);
}

/** The process observes approvals and completed renders directly. No caller
 * can submit an approval receipt or substitute a render record from disk. */
export class HeadlessRenderReview {
  private readonly approvals = new Map<string, string>();
  private readonly renders = new Map<string, string>();
  constructor(private readonly decode: Decode) {}

  recordApproval(edit: ProjectEditResult, planDigest?: string) {
    if (edit.committed) remember(this.approvals, approvalKey(edit.after.timeline), planDigest ?? digest(edit.command));
  }
  recordRender(record: Pick<HeadlessRenderRecord, "renderId" | "status" | "outcome">) {
    if (record.status === "passed") remember(this.renders, record.renderId, digest(record.outcome));
  }

  async analyze(projects: HeadlessProjectWorkflow, briefs: HeadlessCreativeBriefService, input: Target, signal: AbortSignal) {
    const { renderId } = input;
    const before = await briefs.inspectRender(input);
    const binding = before.binding;
    if (!binding || before.status === "unavailable") unavailable("Reverify a render of the current accepted brief.");
    const record = await projects.inspectRender(renderId);
    const outcome = record.outcome as FramekitRenderAndVerifyResult;
    const timeline = outcome.plan?.timeline,
      path = outcome.render?.output?.path;
    const approval = timeline && this.approvals.get(approvalKey(timeline));
    // Rough-cut renders the preview before the store serializes its committed
    // project. Compare values including revision, then hash the store's exact
    // ordering used by the accepted brief. The render receipt remains byte-bound.
    const current = await projects.open(input.projectId);
    if (
      !approval ||
      !timeline ||
      !path ||
      !isDeepStrictEqual(timeline, current.timeline) ||
      digest(current.timeline) !== binding.timelineDigest ||
      this.renders.get(renderId) !== digest(record.outcome)
    )
      unavailable("Use a render and approved edit from this server session.");
    const { record: brief } = await briefs.inspect(input);
    if (brief.state !== "accepted" || brief.digest !== binding.briefDigest) unavailable("Accepted brief changed.");
    const unit = timeline.sequence.frameDuration,
      rate = outcome.plan!.parameters.frameRate;
    const fps = unit && Number(unit.timescale) / Number(unit.value);
    if (!fps || !Number.isInteger(fps) || fps < 12 || fps > 60 || !rate || Number(rate.value) / Number(rate.timescale) !== fps) {
      unavailable("Matching integer sequence and output rates from 12 to 60 fps required.");
    }
    const frame = (t?: RationalTime) => {
      if (!t) return 0;
      const n = BigInt(t.value) * BigInt(fps),
        d = BigInt(t.timescale);
      if (d <= 0n || n < 0n || n % d || !Number.isSafeInteger(Number(n / d))) unavailable("Off-grid timing.");
      return Number(n / d);
    };
    const sequence = timeline.sequence;
    const count = frame(sequence.durationTime);
    if (
      count < 1 ||
      count > fps * 60 ||
      frame(sequence.timecodeStart) ||
      frame(sequence.frameGridOrigin) ||
      sequence.transitions?.length ||
      sequence.titles?.length ||
      sequence.captions?.length
    )
      unavailable("Use a straight-cut, zero-origin sequence up to 60 seconds without overlays.");
    // Match the renderer, including unplaced resources used for required-action checks.
    if (timeline.resources.some((resource) => BigInt(resource.sourceRange?.start.value ?? "0") !== 0n))
      unavailable("Cannot review nonzero source origins against file-local frames.");
    const clips = sequence.occurrences.filter((c) => c.enabled !== false).sort((a, b) => frame(a.startTime) - frame(b.startTime));
    if (
      !clips.length ||
      clips.length > 16 ||
      clips.some((c) => c.track !== 0 || c.role !== "video" || c.transform || c.gainDb || c.fadeIn || c.fadeOut)
    ) {
      unavailable("Up to 16 primary video clips with unmixed sound are supported.");
    }
    let cursor = 0;
    const maps = clips.map((clip): Mapping => {
      const source = timeline.resources.find((r) => r.id === clip.mediaId);
      const startFrame = frame(clip.startTime),
        endFrame = startFrame + frame(clip.durationTime);
      if (!source?.sourceDigest || !source.source || source.sourceKind !== "local-file" || cursor !== startFrame || endFrame <= startFrame)
        unavailable("Incomplete source mapping.");
      cursor = endFrame;
      return {
        occurrenceId: clip.id,
        mediaId: source.id,
        sourceDigest: source.sourceDigest,
        startFrame,
        endFrame,
        sourceStartFrame: frame(clip.sourceStartTime),
      };
    });
    if (cursor !== count) unavailable("Incomplete primary coverage.");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const read: Decode = async (...args) => {
      try {
        return await this.decode(...args);
      } catch {
        deadline.throwIfAborted();
        unavailable("Local decoding failed or exceeded the supported window.");
      }
    };
    const output = await read(path, fps, 0, count, deadline);
    const result = await inspectSignals(
      timeline,
      maps,
      output,
      fps,
      read,
      deadline,
      { ...input, artifactDigest: binding.artifactDigest },
      brief.brief.speechPolicy.kind === "specified" && brief.brief.speechPolicy.value.trim().toLowerCase() === "preserve",
      brief.brief.sourceCoverage.filter((c) => brief.brief.requiredContent.includes(c.requirement)),
    );
    deadline.throwIfAborted();
    const after = await briefs.inspectRender(input);
    if (!isDeepStrictEqual(after.binding, binding) || !isDeepStrictEqual(await projects.inspectRender(renderId), record))
      unavailable("Mapping or artifact changed during analysis.");
    const provider = { id: "ffmpeg-rgb-pcm", version: output.version, policyVersion: 1, fps, size: [32, 18], sampleRate: 16000 };
    return {
      status: "partial",
      binding: { ...binding, renderId, planDigest: approval, mappingDigest: digest(maps), provider },
      ...result,
      reviewRequired: true,
      automaticIteration: false,
      notice:
        "Sampled signal evidence only. Review uncertain findings and subjective choices. Stop if inconclusive or unchanged. A correction requires a fresh preview, approval and render.",
    };
  }
}

async function inspectSignals(
  timeline: TimelineIr,
  maps: Mapping[],
  output: Samples,
  fps: number,
  read: Decode,
  signal: AbortSignal,
  bound: Target & { artifactDigest: string },
  speech: boolean,
  required: { sourceId: string; start: number; end: number; requirement: string }[],
) {
  const findings: (
    | Finding
    | {
        kind: "missing-action";
        occurrenceId: null;
        mediaId: string;
        startFrame: number;
        endFrame: number;
        confidence: "medium";
        observation: string;
        proposal: string;
        downstream: string;
      }
  )[] = [];
  const unsupported = new Set(["caption-timing", "music-dialogue-balance", "semantic-meaning", "subjective-quality"]);
  const mappings = [];
  const audio = levels(output, fps);
  if (!audio) unsupported.add("output-audio");
  if (!speech) unsupported.add("speech-without-preserve-policy");
  const source = async (id: string, first: number, count: number) => {
    const resource = timeline.resources.find((r) => r.id === id);
    if (!resource?.source || resource.sourceKind !== "local-file") unavailable("Missing registered source.");
    const samples = await read(resource.source, fps, first, count, signal);
    if (samples.version !== output.version) unavailable("Decoder changed during analysis.");
    return samples;
  };
  const propose = (
    map: Mapping,
    startFrame: number,
    endFrame: number,
    kind: string,
    observation: string,
    proposal: string,
    downstream: string,
    change?: ReviewFeedback["change"],
  ) => {
    const interval = { ...map, startFrame, endFrame, sourceStartFrame: map.sourceStartFrame + startFrame - map.startFrame };
    const finding: Finding = {
      ...interval,
      kind,
      confidence: kind === "source-mismatch" ? "high" : "medium",
      observation,
      proposal,
      downstream,
    };
    if (change) {
      const { sourceStartFrame: _, ...target } = interval;
      const feedback: ReviewFeedback = { ...bound, ...target, decision: "adjust", reason: observation, change };
      try {
        planReviewFeedback(timeline, feedback, "sha256:" + digest(feedback));
        finding.feedback = feedback;
      } catch {
        finding.proposal += " Manual review required for this timeline.";
      }
    }
    findings.push(finding);
  };
  for (const [index, map] of maps.entries()) {
    signal.throwIfAborted();
    const { startFrame: a, endFrame: b, sourceStartFrame: offset } = map;
    const n = b - a,
      handle = Math.min(offset, Math.ceil(fps / 2));
    const original = await source(map.mediaId, offset - handle, n + handle);
    const errors = Array.from({ length: n }, (_, i) => difference(output, a + i, original, handle + i));
    const worstFrameError = Math.max(...errors);
    const peakRms = audio && Math.max(...audio.slice(a, b));
    mappings.push({ ...map, worstFrameError, peakRms });
    if (worstFrameError > 12) {
      const first = errors.findIndex((e) => e > 12),
        last = n - 1 - [...errors].reverse().findIndex((e) => e > 12);
      propose(
        map,
        a + first,
        a + last + 1,
        "source-mismatch",
        `Decoded picture differs from registered source, peak RGB error ${worstFrameError.toFixed(1)}/255.`,
        "Review this range and render again from the approved source.",
        "The timeline should remain unchanged.",
      );
    }
    for (const prior of maps.slice(0, index)) {
      if (prior.endFrame - prior.startFrame !== n || n < fps / 2) continue;
      let peak = 0,
        motion = 0;
      for (let i = 0; i < n && peak <= 3; i++) {
        peak = Math.max(peak, difference(output, a + i, output, prior.startFrame + i));
        motion = Math.max(motion, difference(output, a + i, output, a));
      }
      if (peak > 3 || motion < 2) continue;
      propose(
        map,
        a,
        b,
        "duplicate-shot",
        `Decoded moving frames repeat ${prior.occurrenceId} within ${peak.toFixed(1)}/255 RGB error.`,
        "Check whether the repetition was intended before dropping this shot.",
        `Later clips would move earlier by ${n} frames.`,
        { type: "keep-take", retainedOccurrenceId: prior.occurrenceId },
      );
      break;
    }
    if (!audio) continue;
    const previous = maps[index - 1];
    if (previous && previous.endFrame === a && a - previous.startFrame >= fps && n >= fps) {
      // Describe sustained shot contrast, not the cause, an instantaneous click or an editing error.
      const summarize = (frames: number[]) => {
        const rms = Math.sqrt(frames.reduce((sum, x) => sum + x * x, 0) / frames.length);
        const active = frames.filter(x => x >= 0.01).length >= fps / 4;
        return { db: 20 * Math.log10(Math.max(1e-8, rms)), active };
      };
      const before = summarize(audio.slice(previous.startFrame, a));
      const after = summarize(audio.slice(a, b));
      if ((before.db <= -55 && after.db >= -35 && after.active) || (after.db <= -55 && before.db >= -35 && before.active)) {
        propose(
          map,
          a,
          b,
          "shot-level-change",
          `Decoded mono RMS from ${previous.occurrenceId} to this shot changes from ${before.db.toFixed(1)} to ${after.db.toFixed(1)} dBFS (whole shots, floor -160).`,
          "Listen across the cut. If unintended, preview a gain change on the louder shot or a continuous sound bed.",
          "Keep the picture timing. Recheck adjacent levels and whether the bed masks important sound.",
        );
      }
    }
    const ref = levels(original, fps);
    if (!ref) {
      unsupported.add("source-audio");
      continue;
    }
    if (peakRms !== undefined && peakRms < 0.001 && Math.max(...ref.slice(handle)) > 0.03) {
      propose(
        map,
        a,
        b,
        "audio-dropout",
        "Decoded output is nearly silent despite active source audio.",
        "Check channel mapping and render this clip again.",
        "Recheck all audio after rendering.",
      );
    }
    if (!speech) continue;
    // An active onset in both the output and preceding source handle can
    // indicate clipped speech. Adjacent contiguous splits are not new onsets.
    const prior = maps[index - 1];
    const continuous =
      prior && prior.sourceDigest === map.sourceDigest && prior.sourceStartFrame + prior.endFrame - prior.startFrame === offset;
    if (!continuous && handle && audio[a]! > 0.01 && ref[handle]! > 0.01 && ref[handle - 1]! > 0.01) {
      let restore = 1;
      while (restore < handle && ref[handle - restore - 1]! > 0.005) restore++;
      propose(
        map,
        a,
        a + 1,
        "clipped-speech",
        "Rendered onset and the preceding source handle both contain active sound. Listen for a clipped word.",
        "Review the preceding audio before extending this clip.",
        `Restoring ${restore} frames would delay following clips.`,
        restore === handle && offset > handle ? undefined : { type: "restore-onset", frames: restore },
      );
    }
    for (let i = a; i < b; ) {
      if (audio[i]! >= 0.003) {
        i++;
        continue;
      }
      let from = i;
      while (i < b && audio[i]! < 0.003) i++;
      if (i - from < 1.5 * fps || from === a || i === b) continue;
      // Downmixing or AAC may shift a threshold crossing. Keep only the shared
      // quiet interval. Reject any activity inside it, including a short word.
      let to = i;
      while (from < to && ref[handle + from - a]! >= 0.003) from++;
      while (to > from && ref[handle + to - a - 1]! >= 0.003) to--;
      if (to - from < 1.5 * fps || ref.slice(handle + from - a, handle + to - a).some((x) => x >= 0.003)) continue;
      const retainFrames = Math.round(0.4 * fps);
      const protectedAction = required.some(
        (r) => r.sourceId === map.mediaId && r.start * fps < offset + to - a && r.end * fps > offset + from - a,
      );
      if (protectedAction) {
        unsupported.add("pause-inside-required-action");
        continue;
      }
      propose(
        map,
        from,
        to,
        "excessive-pause",
        `Source and decoded output contain ${((to - from) / fps).toFixed(2)} s below RMS 0.003 between active passages.`,
        "Listen in context. Preserve intentional pauses or preview shortening the gap.",
        `Later clips would move earlier by ${to - from - retainFrames} frames.`,
        { type: "shorten-pause", retainFrames },
      );
    }
  }
  // Compare landmarks from each required source interval with decoded output.
  // Never infer an action from the requirement name or a timeline entry alone.
  let budget = fps * 60;
  for (const item of required) {
    const first = Math.floor(item.start * fps),
      last = Math.ceil(item.end * fps),
      count = last - first;
    if (count < 1 || count > budget || required.length > 16) {
      unsupported.add("required-range-budget");
      continue;
    }
    budget -= count;
    const expected = await source(item.sourceId, first, count);
    const anchors = [...new Set([0, Math.floor(count / 2), count - 1])];
    const missing = anchors.filter((i) => {
      for (let j = 0; j < output.pixels.length / stride; j++) if (difference(expected, i, output, j) <= 5) return false;
      return true;
    });
    if (!missing.length) continue;
    const closest = maps
      .filter((m) => m.mediaId === item.sourceId)
      .sort((a, b) => Math.abs(a.sourceStartFrame - first) - Math.abs(b.sourceStartFrame - first))[0];
    if (!closest) {
      findings.push({
        kind: "missing-action",
        occurrenceId: null,
        mediaId: item.sourceId,
        startFrame: 0,
        endFrame: output.pixels.length / stride,
        confidence: "medium",
        observation: "No placement for the required source. Required picture samples missing across the searched output.",
        proposal: `Review adding ${item.sourceId} source frames [${first},${last}).`,
        downstream: "Review duration and continuity in a new preview.",
      });
      continue;
    }
    const position = Math.max(
      closest.startFrame,
      Math.min(closest.endFrame - 1, closest.startFrame + first + missing[0]! - closest.sourceStartFrame),
    );
    propose(
      closest,
      position,
      position + 1,
      "missing-action",
      `${missing.length}/${anchors.length} required picture samples absent for ${item.requirement.slice(0, 100)}. Output interval marks a review point, not the missing footage.`,
      `Review restoring ${item.sourceId} source frames [${first},${last}).`,
      "Recheck total duration, neighboring cuts and required content after a new preview.",
    );
  }
  if (!required.length) unsupported.add("missing-action-without-required-ranges");
  return { mappings, findings, unsupported: [...unsupported] };
}
