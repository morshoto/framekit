import { createHash } from "node:crypto";

export const reviewContext = "Every frameReview requires expectedRevision, mediaId and actions.";
export const reviewContextRecovery = "Copy expectedRevision, mediaId and actions from the matching compactReview.arguments.frameReview or review.arguments.frameReview when available. Reuse valid positions without requesting another index page.";
export const reviewDiscovery = reviewContext
  + " Use compactReview.arguments when provided. For known times skip the index. Request up to 12 distinct positions per call."
  + " Follow nextCursor as cursor only for unseen evidence. Stop paging when nextCursor is absent or repeats.";

// Shared by tools/list and input validation so fixes use the advertised field names.
export const reviewFields = {
  expectedRevision: "Copy the full timeline.revision object (id, sequence, timestamp) from headless.project.inspect for this project.",
  mediaId: "Use the registered video resource.id returned by headless.media.register in this project. For multiple sources use the first ID as mediaId, the rest as additionalMediaIds with indexOnly=true. For grouped positions keep the first mediaId on frameReview and include scopeMediaIds and each position’s mediaId.",
  actions: "Supply a nonempty array of requested action labels in order. Report missingActions from the plan without inventing matches.",
  targetSeconds: "Use a nonnegative number in seconds from the first video frame. For a single observation or cursor, repeat the original seek in frameReview.targetSeconds.",
  observation: "Copy pageId, sourceDigest, frameId (frame.id), start and end as issued. Bounds are half-open integer ticks, not seconds. Use kind unknown with confidence null and no label when unsure, or kind interpretation with a label and numeric confidence from 0 to 1.",
};

export function reviewFieldHint(path: PropertyKey[]): string | undefined {
  if (path[0] !== "frameReview") return;
  const key = path[1];
  if (key === "observations") return reviewFields.observation;
  if (key === "positions" && path.at(-1) === "targetSeconds") return reviewFields.targetSeconds;
  return key !== undefined && Object.hasOwn(reviewFields, key) ? reviewFields[key as keyof typeof reviewFields] : undefined;
}

/** Failed requests have no trusted page or interval. Never reflect their payload. */
export function failedObservationTrace(input: unknown, code: unknown) {
  if (!input || typeof input !== "object" || !("frameReview" in input)) return;
  const review = input.frameReview;
  if (!review || typeof review !== "object") return;
  const count = Number("observation" in review)
    + ("observations" in review && Array.isArray(review.observations) ? review.observations.length : 0);
  if (!count || count > 12) return;
  const request = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const reason = typeof code === "string" && /^(INPUT_INVALID|VISUAL_[A-Z_]+)$/.test(code) ? code : "request_failed";
  return Array.from({ length: count }, (_, index) => ({
    id: "sha256:" + createHash("sha256").update(JSON.stringify([request, index])).digest("hex"),
    origin: "validation", disposition: "unresolved", reason, source: { status: "missing" },
  }));
}
