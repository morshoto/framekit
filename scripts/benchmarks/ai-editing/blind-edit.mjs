import { createHash } from "node:crypto";

export function planDigest(plan) {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

function overlaps(a, b) {
  return a.source === b.source && a.start < b.end && b.start < a.end;
}

function contains(span, frame) {
  return frame?.source === span.source && span.start <= frame.frame && frame.frame < span.end;
}

// Evaluator only. The key and the independent frame ledger never go to the planner.
// All positions are decoded frame numbers, with exclusive ends.
export function scoreEdit(key, frames, plan, review) {
  const { stage, interventions, selections, missing } = plan;
  if (!["first", "revision", "rescue"].includes(stage) ||
      !Number.isSafeInteger(interventions) || interventions < 0 ||
      (stage === "first" && interventions !== 0)) {
    throw new Error("Invalid stage or intervention count");
  }
  const ledger = new Map();
  for (const frame of frames) {
    if (!frame.id || ledger.has(frame.id) || !Number.isSafeInteger(frame.frame) ||
        frame.frame < 0 || !(frame.frame < key.sources[frame.source])) {
      throw new Error("Invalid or duplicate frame");
    }
    ledger.set(frame.id, frame);
  }

  const failures = new Set();
  if (!Array.isArray(missing) || missing.length !== key.absent.length ||
      !key.absent.every(a => missing.includes(a))) {
    failures.add("missing-actions");
  }
  let duration = 0;
  let next = 0;
  for (const [index, shot] of selections.entries()) {
    const { start, end, source, evidence } = shot;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= end || !(end <= key.sources[source])) failures.add("range");
    if (key.forbidden.some(span => overlaps(span, shot))) failures.add("forbidden");
    if (selections.slice(0, index).some(span => overlaps(span, shot))) failures.add("replay");
    duration += end - start;
    if (!evidence.length) failures.add("unlabeled");
    // Editing can reorder shots, but playback within a shot runs forward.
    let previousFrame = -1;
    for (const [i, item] of evidence.entries()) {
      const target = key.required[next++];
      const frame = ledger.get(item.id);
      if (!target || target.action !== item.action || !contains(shot, frame) ||
          !contains(target, frame)) {
        failures.add("action-evidence");
        continue;
      }
      if (frame.frame < previousFrame) failures.add("playback-order");
      previousFrame = frame.frame;
      const covered = Math.min(end, target.end) - Math.max(start, target.start);
      if (covered < 0.8 * (target.end - target.start)) failures.add("coverage");
      if ((i === 0 && Math.abs(start - target.start) > 2) ||
          (i === evidence.length - 1 && Math.abs(end - target.end) > 2)) {
        failures.add("boundary");
      }
    }
  }
  if (!next || next !== key.required.length) failures.add("required-actions");
  if (duration < key.duration[0] || duration > key.duration[1]) failures.add("duration");
  const digest = planDigest(plan);
  const reviewed = review?.digest === digest;
  if (reviewed) {
    for (const field of ["order", "pacing", "fit"]) {
      if (review[field] !== true) failures.add(field);
    }
  }
  const creative = failures.size ? "rejected" : reviewed ? "accepted" : "unreviewed";
  return { digest, stage, interventions, duration, failures: [...failures], creative,
    unaided: stage === "first" && creative === "accepted" };
}
