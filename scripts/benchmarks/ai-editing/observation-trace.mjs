import { isDeepStrictEqual } from "node:util";
import { planDigest } from "./blind-edit.mjs";

const digest = value => "sha256:" + planDigest(value);
const present = value => typeof value === "string" && value.trim().length > 0;

function readReceipt(response) {
  if (response?.isError || !Array.isArray(response?.content)) return;
  try {
    return JSON.parse(response.content.find(item => item?.type === "text")?.text);
  } catch {
    // A partial capture is still a dispatch.
  }
}

function explained(receipt, review, item, index) {
  const row = receipt.decisions[index];
  const trace = receipt.observationTrace[index];
  const id = review.observations ? digest([receipt.batchId, index]) : digest([item?.pageId, item?.frameId]);
  if (!item || !present(item.frameId) || !present(item.sourceDigest) || !present(review.mediaId)
      || row?.id !== id || trace?.id !== id || trace.origin !== "planner"
      || row.frameId !== item.frameId || !present(row.nextAction) || row.decision !== trace.reason
      || (item.targetSeconds ?? review.targetSeconds) !== row.targetSeconds
      || item.sourceDigest !== receipt.sourceDigest || (item.mediaId ?? review.mediaId) !== receipt.mediaId
      || (!review.observations && (row.mediaId !== receipt.mediaId || row.sourceDigest !== receipt.sourceDigest))) return false;
  const source = trace.source;
  if (source?.status === "missing") {
    return row.decision === "stale" ? trace.disposition === "unresolved"
      : ["wrong_media", "seek_mismatch", "contradiction", "invalid"].includes(row.decision)
        && row.validation === row.decision && trace.disposition === "rejected";
  }
  if (source?.status !== "bound" || source.frameId !== item.frameId || source.mediaId !== receipt.mediaId
      || source.sourceDigest !== receipt.sourceDigest || source.start !== item.start || source.end !== item.end
      || !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) || item.start < 0 || item.start >= item.end
      || !(Number(source.timebase?.value) > 0 && Number(source.timebase?.timescale) > 0)
      || !["accepted", "duplicate"].includes(row.validation)) return false;
  if (row.decision === "selected") {
    if (!Array.isArray(receipt.shots) || !Number.isSafeInteger(trace.shotOrder) || trace.shotOrder < 1) return false;
    const shot = receipt.shots[trace.shotOrder - 1]?.observation;
    return trace.disposition === "selected" && item.kind === "interpretation" && item.confidence > 0
      && shot?.frameId === item.frameId && shot.mediaId === receipt.mediaId && shot.sourceDigest === item.sourceDigest
      && shot.start === source.start && shot.end === source.end && isDeepStrictEqual(shot.timebase, source.timebase)
      && isDeepStrictEqual(shot.revision, receipt.revision) && shot.kind === item.kind
      && present(item.label) && shot.label === item.label.trim() && shot.confidence === item.confidence;
  }
  if (row.decision === "insufficient_context") return trace.disposition === "unresolved";
  return ["redundant", "budget", "excluded"].includes(row.decision) && trace.disposition === "rejected";
}

// Supplemental trace integrity check on one installed-client case, independent
// of the frozen blind score. Never return source data or editor annotations.
export function auditObservationTrace(calls) {
  const batches = new Map();
  const credited = new Set();
  let submitted = 0;
  for (const { name, args, r } of calls) {
    const review = args?.frameReview;
    if (name !== "rough-cut.plan" || !review) continue;
    const items = Array.isArray(review.observations) ? review.observations
      : Object.hasOwn(review, "observation") ? [review.observation] : [];
    if (!items.length) continue;
    const receipt = readReceipt(r);
    let replay = false;
    if (review.observations && present(receipt?.batchId)) {
      const submission = [args.projectId, review.expectedRevision, review.mediaId, items];
      if (batches.has(receipt.batchId)) {
        if (!isDeepStrictEqual(batches.get(receipt.batchId), submission)) {
          submitted += items.length;
          continue;
        }
        replay = true;
      } else batches.set(receipt.batchId, submission);
    }
    if (!replay) submitted += items.length;
    const valid = present(receipt?.revision?.id) && isDeepStrictEqual(review.expectedRevision, receipt.revision)
      && review.mediaId === receipt.mediaId && (!review.observations || present(receipt.batchId))
      && Array.isArray(receipt.missingActions) && Array.isArray(receipt.decisions)
      && Array.isArray(receipt.observationTrace) && receipt.observationTrace.length <= items.length
      && receipt.decisions.length <= items.length;
    for (const [index, item] of items.entries()) {
      // A replay can invalidate prior evidence, never repair or multiply it.
      if (replay) {
        if (!valid || !explained(receipt, review, item, index)) credited.delete(digest([receipt.batchId, index]));
      } else if (valid && explained(receipt, review, item, index)) {
        credited.add(receipt.decisions[index].id);
      }
    }
  }
  const count = credited.size;
  return { explained: count, submitted, pass: submitted ? count === submitted : null };
}
