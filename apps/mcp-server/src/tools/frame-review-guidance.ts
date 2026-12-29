// Shared by tools/list and input validation so fixes use the advertised field names.
export const reviewFields = {
  expectedRevision: "Copy the full timeline.revision object (id, sequence, timestamp) from headless.project.inspect for this project.",
  mediaId: "Use the registered video resource.id returned by headless.media.register in this project.",
  actions: "Supply a nonempty array of requested action labels in order. Report missingActions from the plan without inventing matches.",
  targetSeconds: "Use a nonnegative number in seconds from the first video frame. Repeat the original seek on submission.",
  observation: "Copy pageId, sourceDigest, frameId (frame.id), start and end as issued. Bounds are half-open integer ticks, not seconds. Use kind unknown with confidence null and no label when unsure, or kind interpretation with a label and numeric confidence from 0 to 1.",
};

export function reviewFieldHint(path: PropertyKey[]): string | undefined {
  if (path[0] !== "frameReview") return;
  const key = path[1];
  if (key === "observations") return reviewFields.observation;
  if (key === "positions" && path.at(-1) === "targetSeconds") return reviewFields.targetSeconds;
  return key !== undefined && Object.hasOwn(reviewFields, key) ? reviewFields[key as keyof typeof reviewFields] : undefined;
}
