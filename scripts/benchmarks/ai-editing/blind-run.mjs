const bytes = value => Buffer.byteLength(JSON.stringify(value));
const nonempty = value => typeof value === "string" && value.trim().length > 0;

// Input is the installed client's production-only tools/call log. Count JSON
// payloads without JSON-RPC envelopes. Return no media, labels or local paths.
export function measureBlindRun(calls) {
  if (!calls.length) throw new Error("Empty production trace");
  const receipts = new Set();
  let replayedBatches = 0;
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
    if (review?.indexOnly === true) indexCalls++;
    const items = review?.observations ?? (review?.observation ? [review.observation] : []);
    if (r.isError) {
      submitted += items.length;
      errors++;
      continue;
    }
    const count = r.content.filter(item => item.type === "image" && nonempty(item.data)).length;
    images += count;
    if (count) firstImageMs = Math.min(firstImageMs ?? end, end);
    if (!items.length) continue;
    // Decisions follow request order, including repeated frames. Replanning
    // may echo a receipt, but must never count the same batch a second time.
    const { batchId, decisions } = JSON.parse(r.content[0].text);
    if (nonempty(batchId)) {
      if (receipts.has(batchId)) {
        replayedBatches++;
        continue;
      }
      receipts.add(batchId);
    }
    submitted += items.length;
    if (!Array.isArray(decisions) || decisions.length > items.length) continue;
    for (const [i, row] of decisions.entries()) {
      if (nonempty(row?.frameId) && row.frameId === items[i].frameId &&
          nonempty(row.decision) && nonempty(row.nextAction)) explained++;
    }
  }
  return { calls: calls.length, elapsedMs, firstImageMs, images, indexCalls,
    requestBytes, responseBytes, errors, submitted, explained,
    replayedBatches, explainedFraction: submitted ? explained / submitted : null,
    targets: {
      firstImage: firstImageMs !== null && firstImageMs <= 30_000,
      index: indexCalls <= 2,
      calls: calls.length < 30,
      explanations: submitted ? explained === submitted : null,
    } };
}

function flags(items, count) {
  return Array.isArray(items) && items.length === count &&
    Array.from(items).every(item => typeof item === "boolean");
}

function axis(items) {
  if (!flags(items, 5)) return null;
  const score = 2 * items.filter(Boolean).length;
  return { score, pass: score >= 9 };
}

// Independent #1290 follow-up rubric. The reviewer supplies four visible
// beats, three binary checks and quality ratings in quarter steps (0–4).
// This never changes v1 acceptance, technical verification or native status.
export function scoreBlindReview(artifact, vote) {
  if (!nonempty(artifact?.plan) || !nonempty(artifact.mp4) ||
      vote?.plan !== artifact.plan || vote.mp4 !== artifact.mp4) return null;
  const checks = [vote.order, vote.missing, vote.clean];
  const ratings = [vote.pacing, vote.continuity, vote.fit];
  let creative = null;
  if (flags(vote.beats, 4) && flags(checks, 3) &&
      ratings.every(n => Number.isInteger(n) && n >= 0 && n <= 4)) {
    const score = 5 * vote.beats.filter(Boolean).length + 10 * checks.filter(Boolean).length +
      (20 * vote.pacing + 15 * vote.continuity + 15 * vote.fit) / 4;
    creative = { score, pass: score >= 88 };
  }
  return { creative, schema: axis(vote.schema), visual: axis(vote.visual), planning: axis(vote.planning) };
}
