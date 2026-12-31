import { isDeepStrictEqual } from "node:util";

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const nonempty = value => typeof value === "string" && value.trim().length > 0;

// Input is the installed client's production-only tools/call log. Count JSON
// payloads without JSON-RPC envelopes. Return no media, labels or local paths.
export function measureBlindRun(calls) {
  return measure(calls, 1);
}

// Keep the historical parser available for reproducing sealed reports.
// Include dispatch-only records with no r or ms. Cancellation is explicit.
export function measureBlindRunV2(calls) {
  return measure(calls, 2);
}

function page(review) {
  return review && (review.indexOnly === true ||
    !["targetSeconds", "position", "positions", "observation", "observations", "motion", "replan"]
      .some(key => Object.hasOwn(review, key)));
}

function bound(receipt, review, item, row) {
  // Batch rows inherit their identity from the envelope. Singular rows
  // repeat it. Public scoring projections omit some request fields.
  return nonempty(receipt.revision?.id) && nonempty(receipt.mediaId) &&
    nonempty(receipt.sourceDigest) && nonempty(row.id) && nonempty(row.validation) &&
    (!review.expectedRevision || isDeepStrictEqual(review.expectedRevision, receipt.revision)) &&
    (review.mediaId === undefined || review.mediaId === receipt.mediaId) &&
    (item.mediaId === undefined || item.mediaId === receipt.mediaId) &&
    (item.sourceDigest === undefined || item.sourceDigest === receipt.sourceDigest) &&
    (review.observations ? nonempty(receipt.batchId) :
      row.mediaId === receipt.mediaId && row.sourceDigest === receipt.sourceDigest) &&
    ((item.targetSeconds ?? review.targetSeconds) === undefined ||
      (item.targetSeconds ?? review.targetSeconds) === row.targetSeconds);
}

function measure(calls, version) {
  const current = version === 2;
  let unanswered = 0, cancelled = 0, unansweredObservations = 0;
  if (!calls.length) throw new Error("Empty production trace");
  const receipts = new Map();
  const singular = new Map();
  let replayedBatches = 0;
  const start = calls[0].t;
  const unknownStart = current && start === undefined && calls[0].r == null;
  let firstImageMs = null, elapsedMs = 0, images = 0, indexCalls = 0, errors = 0;
  let requestBytes = 0, responseBytes = 0, submitted = 0, explained = 0;
  for (const { name, args, t, ms, r, cancelled: aborted } of calls) {
    const review = args?.frameReview;
    const items = review?.observations ?? (review?.observation ? [review.observation] : []);
    requestBytes += bytes({ name, arguments: args });
    if (current ? page(review) : review?.indexOnly === true) indexCalls++;
    if (current && aborted === true) cancelled++;
    if (current && r == null) {
      unanswered++;
      unansweredObservations += items.length;
      if (t !== undefined && (!Number.isSafeInteger(t) || t < 0 || t < start)) {
        throw new Error("Invalid trace timing");
      }
      if (!unknownStart && t !== undefined) elapsedMs = Math.max(elapsedMs, t - start);
      continue;
    }
    if (!Number.isSafeInteger(t) || t < 0 || t < start || !Number.isSafeInteger(ms) || ms < 0) {
      throw new Error("Invalid trace timing");
    }
    const end = unknownStart ? null : t - start + ms;
    if (end !== null && !Number.isSafeInteger(end)) throw new Error("Invalid trace timing");
    if (end !== null) elapsedMs = Math.max(elapsedMs, end);
    responseBytes += bytes(r);
    if (current && !Array.isArray(r.content) && !r.isError) {
      submitted += items.length;
      continue;
    }
    if (r.isError) {
      submitted += items.length;
      errors++;
      continue;
    }
    const count = r.content.filter(item => item?.type === "image" && nonempty(item.data)).length;
    images += count;
    if (count && end !== null) firstImageMs = Math.min(firstImageMs ?? end, end);
    if (!items.length) continue;
    // Decisions follow request order, including repeated frames. Replanning
    // may echo a receipt, but must never count the same batch a second time.
    let receipt;
    try {
      receipt = JSON.parse(r.content.find(item => item?.type === "text")?.text);
    } catch {
      // Missing or non-JSON responses still count toward coverage.
    }
    const { batchId, decisions } = receipt ?? {};
    if (nonempty(batchId)) {
      const submission = JSON.stringify(current
        ? [args.projectId, review.expectedRevision, review.mediaId, review.targetSeconds, items] : items);
      if (receipts.has(batchId)) {
        // A stale receipt cannot explain a different submission.
        if (receipts.get(batchId) !== submission) submitted += items.length;
        replayedBatches++;
        continue;
      }
      receipts.set(batchId, submission);
    }
    submitted += items.length;
    if (!Array.isArray(decisions) || decisions.length > items.length) continue;
    const credited = new Set();
    for (const [i, row] of decisions.entries()) {
      if (nonempty(row?.frameId) && row.frameId === items[i]?.frameId &&
          nonempty(row.decision) && nonempty(row.nextAction) &&
          (!current || (!credited.has(row.id) && bound(receipt, review, items[i], row)))) {
        if (current && !review.observations && !nonempty(batchId)) {
          // Only a bound decision can establish a replay. A changed submission
          // with the same ID stays in the denominator without receiving credit.
          const evidence = { name, args, receipt };
          if (singular.has(row.id)) {
            if (isDeepStrictEqual(singular.get(row.id), evidence)) submitted--;
            continue;
          }
          singular.set(row.id, evidence);
        }
        credited.add(row.id);
        explained++;
      }
    }
  }
  return { ...(current ? { version, unanswered, cancelled, unansweredObservations, elapsedLowerBoundMs: unknownStart ? null : elapsedMs } : {}),
    calls: calls.length, elapsedMs: unanswered ? null : elapsedMs, firstImageMs, images, indexCalls,
    requestBytes, responseBytes, errors, submitted, explained,
    replayedBatches, explainedFraction: submitted ? explained / submitted : null,
    targets: {
      firstImage: firstImageMs !== null && firstImageMs <= 30_000 ? true : unanswered ? null : false,
      index: indexCalls <= 2,
      calls: calls.length < 30,
      explanations: unansweredObservations ? null : submitted ? explained === submitted : null,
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

// The evaluator pins the assignment before generation and computes the run
// record from independent install checks and artifact bytes. Never source the
// pin, generators or installedMatch from a ballot.
export function scoreQualifiedReview(pin, run, vote) {
  const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const revision = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
  if (!digest(pin?.archive) || !revision(pin.commit) || !revision(pin.tree) ||
      !nonempty(pin.version) || !nonempty(pin.caseId) || !nonempty(pin.reviewer) ||
      !["first", "revision", "rescue"].includes(pin.stage) ||
      run?.installedMatch !== true || run.runtimeCommit !== pin.commit ||
      !Array.isArray(run.generators) || !run.generators.length ||
      !run.generators.every(nonempty) || run.generators.includes(pin.reviewer) ||
      vote?.reviewer !== pin.reviewer) return null;
  for (const key of ["archive", "commit", "tree", "version", "caseId", "stage"]) {
    if (pin[key] !== run[key] || pin[key] !== vote[key]) return null;
  }
  for (const key of ["plan", "mp4", "log"]) {
    if (!digest(run[key]) || run[key] !== vote[key]) return null;
  }
  return scoreBlindReview(run, vote);
}
