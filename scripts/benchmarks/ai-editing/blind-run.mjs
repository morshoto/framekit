const bytes = value => Buffer.byteLength(JSON.stringify(value));
const nonempty = value => typeof value === "string" && value.trim().length > 0;

// Input is the installed client's production-only tools/call log. Count JSON
// payloads without JSON-RPC envelopes. Return no media, labels or local paths.
export function measureBlindRun(calls) {
  if (!calls.length) throw new Error("Empty production trace");
  const start = calls[0].t;
  let firstImageMs = null, elapsedMs = 0, images = 0, indexCalls = 0, errors = 0;
  let requestBytes = 0, responseBytes = 0, submitted = 0, explained = 0;
  for (const { name, args, t, ms, r } of calls) {
    if (!Number.isSafeInteger(t) || t < start || !Number.isSafeInteger(ms) || ms < 0) {
      throw new Error("Invalid trace timing");
    }
    const end = t - start + ms;
    elapsedMs = Math.max(elapsedMs, end);
    requestBytes += bytes({ name, arguments: args });
    responseBytes += bytes(r);
    const review = args.frameReview;
    if (review?.indexOnly || review?.cursor) indexCalls++;
    const items = review?.observations ?? (review?.observation ? [review.observation] : []);
    submitted += items.length;
    if (r.isError) {
      errors++;
      continue;
    }
    const count = r.content.filter(item => item.type === "image" && nonempty(item.data)).length;
    images += count;
    if (count) firstImageMs = Math.min(firstImageMs ?? end, end);
    if (!items.length) continue;
    // Decisions follow request order, including repeated frames. Replanning
    // may echo a receipt, but must never count the same batch a second time.
    const { decisions } = JSON.parse(r.content[0].text);
    if (!Array.isArray(decisions) || decisions.length > items.length) continue;
    for (const [i, row] of decisions.entries()) {
      if (nonempty(row?.frameId) && row.frameId === items[i].frameId &&
          nonempty(row.decision) && nonempty(row.nextAction)) explained++;
    }
  }
  return { calls: calls.length, elapsedMs, firstImageMs, images, indexCalls,
    requestBytes, responseBytes, errors, submitted, explained,
    explainedFraction: submitted ? explained / submitted : null };
}
