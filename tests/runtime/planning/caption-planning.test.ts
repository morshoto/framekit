import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore, pinAnalysisEvidence, verifyLocalMediaSource } from "../../../packages/runtime/src/index.js";
import { planCaptionGroups } from "../../../packages/runtime/src/planning/caption-planning.js";

const revision = { id: "r1", sequence: 1, timestamp: "2026-01-01T00:00:00.000Z" };
const provider = { id: "speech", provider: "fixture", version: "1", model: "model-v1", configurationDigest: "config-v1" };

async function fixture(words = [{ text: "Hello", start: 1, end: 1.4, confidence: 0.98 }, { text: "world.", start: 1.5, end: 2, confidence: 0.96 }, { text: "Again", start: 3, end: 3.4, confidence: 0.6 }]) {
  const dir = await mkdtemp(join(tmpdir(), "framekit-captions-"));
  const path = join(dir, "source.mov");
  await writeFile(path, "known source");
  const source = { mediaId: "m", source: path, sourceDigest: createHash("sha256").update("known source").digest("hex"), mediaKind: "video" as const, duration: 10 };
  const speech = { coverageProvenance: "provider" as const, schemaVersion: 1 as const, mediaId: "m", sourceIdentity: source, revision, provider,
    requestedRange: { start: 0, end: 10 }, observedRange: { start: 0, end: 10 }, sourceTimebase: { value: "1", timescale: "1000" }, capability: "transcription-only" as const,
    words };
  const record = { mediaId: "m", source: path, sourceIdentity: source, analysisRevision: revision, speech,
    semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
    analysis: [{ capability: "speech" as const, status: "analyzed" as const, provenance: { source, analyzer: provider, ranges: [{ start: 0, end: 10 }] } }] };
  const index = new InMemorySemanticMediaIndexStore();
  await index.save(record);
  const artifacts = new InMemoryAnalysisArtifactStore();
  const current = { kind: "speech" as const, source, provider, revision, range: { start: 0, end: 10 } };
  const ref = await pinAnalysisEvidence(index, artifacts, current, verifyLocalMediaSource);
  const snapshot = { projectId: "p", projectName: "P", revision, media: [source], timeline: { id: "t", name: "T", duration: 30, frameDuration: { value: "1", timescale: "10" },
    clips: [{ id: "clip", mediaId: "m", name: "Interview", start: 20, duration: 10, sourceStart: 0, sourceStartTime: { value: "0", timescale: "1" }, startTime: { value: "20", timescale: "1" }, durationTime: { value: "10", timescale: "1" }, track: 1 }], storyElements: [], captions: [], markers: [] } };
  const request = { snapshot, projectId: "p", timelineId: "t", revision, occurrenceId: "clip", style: "basic" as const, maxWordsPerGroup: 2, maxCharsPerLine: 20, maxLines: 2, emphasisWordIndices: [0] };
  return { dir, path, source, ref, current, artifacts, snapshot, request, index };
}

test("known words produce read-only frame-mapped caption groups and traceable emphasis", async () => {
  const f = await fixture();
  try {
    const before = structuredClone(f.request.snapshot);
    const result = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.deepEqual(f.request.snapshot, before);
    assert.equal(result.plan.reviewRequired, true);
    assert.equal(result.plan.groups.length, 2);
    assert.deepEqual(result.plan.groups[0]!.lines, ["Hello world."]);
    assert.equal(result.plan.groups[0]!.words[0]!.sequenceRange.start, 21);
    assert.ok(result.plan.groups[0]!.sequenceRange.startTime);
    assert.equal(result.plan.groups[0]!.emphasis[0]!.wordIndex, 0);
    assert.match(result.plan.groups[0]!.emphasis[0]!.reason, /review/i);
    assert.ok(result.plan.warnings.some((warning) => /confidence/i.test(warning)));
    assert.equal(result.plan.nativeTitleStatus, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("high confidence does not remove the transcription and timing review warning", async () => {
  const f = await fixture([{text:"Hello",start:1,end:1.4,confidence:0.99}]);
  try {
    const result=await planCaptionGroups(f.request,f.ref,f.current,f.artifacts,verifyLocalMediaSource);
    assert.equal(result.status,"available");
    if(result.status!=="available") return;
    assert.ok(result.plan.warnings.some((warning)=>/confidence does not verify.*text.*timing/i.test(warning)));
    assert.equal(result.plan.warnings.some((warning)=>/low-confidence/i.test(warning)),false);
    assert.equal(result.plan.reviewRequired,true);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("caption planning cannot swap pinned evidence during source verification", async () => {
  const f = await fixture();
  try {
    const baseline = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(baseline.status, "available");
    const record = await f.index.load(f.source);
    assert.ok(record?.speech);
    record.speech.words[0]!.text = "Changed";
    await f.index.save(record);
    const other = await pinAnalysisEvidence(f.index, f.artifacts, f.current, verifyLocalMediaSource);
    assert.notEqual(other.artifactDigest, f.ref.artifactDigest);
    const mutableRef = structuredClone(f.ref);
    const result = await planCaptionGroups(f.request, mutableRef, f.current, f.artifacts, async (source) => {
      mutableRef.artifactDigest = other.artifactDigest;
      await verifyLocalMediaSource(source);
    });
    assert.deepEqual(result, baseline);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("stale source and unsupported animation never produce a caption plan", async () => {
  const f = await fixture();
  try {
    assert.equal((await planCaptionGroups({ ...f.request, style: "animated" }, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "unsupported");
    const stale = { ...f.request, revision: { ...revision, sequence: 2 } };
    assert.equal((await planCaptionGroups(stale, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
    await writeFile(f.path, "changed source");
    assert.equal((await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("repinned source speech is remapped for a changed timeline revision", async () => {
  const f = await fixture();
  try {
    const next = { ...revision, id: "r2", sequence: 2 };
    const current = { ...f.current, revision: next };
    const ref = await pinAnalysisEvidence(f.index, f.artifacts, current, verifyLocalMediaSource);
    const moved = { ...f.snapshot.timeline.clips[0]!, start: 5, startTime: { value: "5", timescale: "1" } };
    const snapshot = { ...f.snapshot, revision: next, timeline: { ...f.snapshot.timeline, clips: [moved] } };
    const result = await planCaptionGroups({ ...f.request, snapshot, revision: next }, ref, current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      assert.equal(result.plan.groups[0]!.words[0]!.sequenceRange.start, 6);
      assert.equal(result.plan.revision.id, "r2");
      assert.equal(result.plan.analysisRef.analysisRevision.id, "r1");
    }
    assert.equal((await planCaptionGroups({ ...f.request, snapshot, revision: next }, f.ref, current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
    await writeFile(f.path, "changed");
    assert.equal((await planCaptionGroups({ ...f.request, snapshot, revision: next }, ref, current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("trimmed boundaries and insufficient transcript coverage are explicit", async () => {
  const f = await fixture();
  try {
    const crossing = { ...f.snapshot.timeline.clips[0]!, sourceStart: 1.2, sourceStartTime: { value: "12", timescale: "10" }, duration: 8, durationTime: { value: "8", timescale: "1" } };
    const snapshot = { ...f.snapshot, timeline: { ...f.snapshot.timeline, clips: [crossing] } };
    const result = await planCaptionGroups({ ...f.request, snapshot }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});


test("trim and repeated occurrences map source words independently", async () => {
  const f = await fixture();
  try {
    const trimmed = { ...f.snapshot.timeline.clips[0]!, id: "trim", start: 10, startTime: { value: "10", timescale: "1" }, sourceStart: 1, sourceStartTime: { value: "1", timescale: "1" }, duration: 3, durationTime: { value: "3", timescale: "1" } };
    const repeated = { ...f.snapshot.timeline.clips[0]!, id: "repeat", start: 0, startTime: { value: "0", timescale: "1" } };
    const snapshot = { ...f.snapshot, timeline: { ...f.snapshot.timeline, clips: [trimmed, repeated] } };
    const first = await planCaptionGroups({ ...f.request, snapshot, occurrenceId: "trim" }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    const second = await planCaptionGroups({ ...f.request, snapshot, occurrenceId: "repeat" }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(first.status, "available"); assert.equal(second.status, "available");
    if (first.status === "available" && second.status === "available") {
      assert.equal(first.plan.groups[0]!.words[0]!.sequenceRange.start, 10);
      assert.equal(second.plan.groups[0]!.words[0]!.sequenceRange.start, 1);
    }
    const partial = { ...f.current, range: { start: 0, end: 2 } };
    assert.equal((await planCaptionGroups({ ...f.request, snapshot, occurrenceId: "trim" }, f.ref, partial, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("overlapping frame-rounded groups are unavailable rather than silently shifted", async () => {
  const f = await fixture([{ text: "First.", start: 1.01, end: 1.04, confidence: 0.9 }, { text: "Next", start: 1.05, end: 1.08, confidence: 0.9 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 1 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "unavailable");
    if (result.status === "unavailable") assert.match(result.reason, /overlap/i);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("sampled frame boundaries preserve readable adjacent caption groups", async () => {
  const f = await fixture([{ text: "First.", start: 1.01, end: 1.24, confidence: 0.9 }, { text: "Next", start: 1.24, end: 1.48, confidence: 0.9 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 1 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const [first, second] = result.plan.groups;
    assert.deepEqual(first!.lines, ["First."]); assert.deepEqual(second!.lines, ["Next"]);
    assert.equal(first!.sequenceRange.start, 21.1); assert.equal(first!.sequenceRange.end, 21.3);
    assert.equal(second!.sequenceRange.start, 21.3); assert.equal(second!.sequenceRange.end, 21.5);
    assert.equal(first!.words[0]!.sequenceRange.start, 21.01);
    assert.equal(first!.words[0]!.frameAlignedRange.start, 21);
    assert.ok(result.plan.warnings.some((warning) => /sampled.*frame/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("sample-free words remain visible with neighboring sampled speech", async () => {
  const words = [{ text: "First.", start: 1.01, end: 1.24, confidence: 0.9 },
    { text: "brief", start: 1.24, end: 1.25, confidence: 0.9 },
    { text: "next", start: 1.25, end: 1.48, confidence: 0.9 }];
  const f = await fixture(words);
  try {
    const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 2 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available", JSON.stringify(result));
    if (result.status !== "available") return;
    const groups = result.plan.groups;
    assert.deepEqual(groups.flatMap((group) => group.words.map((word) => word.text)), words.map((word) => word.text));
    assert.ok(groups.every((group) => group.sequenceRange.end > group.sequenceRange.start));
    assert.ok(groups.some((group) => group.words.some((word) => word.text === "brief") && group.words.length > 1));
    for (let n = 210; n < 215; n++) {
      const time = n / 10;
      const active = groups.filter((group) => time >= group.sequenceRange.start - 1e-9 && time < group.sequenceRange.end - 1e-9);
      assert.ok(active.length <= 1);
      for (const [index, word] of words.entries()) if (time >= 20 + word.start - 1e-9 && time < 20 + word.end - 1e-9) {
        assert.ok(active[0]?.words.some((item) => item.wordIndex === index));
      }
    }
    assert.ok(result.plan.warnings.some((warning) => /sample/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("sample-free words alone cannot manufacture a caption frame", async () => {
  const f = await fixture([{ text: "First.", start: 1.01, end: 1.24, confidence: 0.9 },
    { text: "Second.", start: 1.24, end: 1.48, confidence: 0.9 },
    { text: "Bridge", start: 1.48, end: 1.64, confidence: 0.9 },
    { text: "Third", start: 2.01, end: 2.02, confidence: 0.9 },
    { text: "Fourth", start: 2.21, end: 2.22, confidence: 0.9 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 2 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("sampled caption boundaries retain exact fractional frame timing", async () => {
  const f = await fixture([{ text: "First.", start: 1.01, end: 1.24, confidence: 0.9 }, { text: "Next", start: 1.24, end: 1.48, confidence: 0.9 }]);
  try {
    f.snapshot.timeline.frameDuration = { value: "1001", timescale: "30000" };
    const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 1 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.equal(result.plan.groups.length, 2);
    for (const group of result.plan.groups) {
      const start = group.sequenceRange.startTime!; const duration = group.sequenceRange.durationTime!;
      assert.equal((BigInt(start.value) * 30000n) % (BigInt(start.timescale) * 1001n), 0n);
      assert.equal((BigInt(duration.value) * 30000n) % (BigInt(duration.timescale) * 1001n), 0n);
      const word = group.words[0]!;
      assert.ok(group.sequenceRange.start >= word.sequenceRange.start - 1e-9);
      assert.ok(group.sequenceRange.start - word.sequenceRange.start < 1001 / 30000);
      assert.ok(group.sequenceRange.end >= word.sequenceRange.end - 1e-9);
      assert.ok(group.sequenceRange.end - word.sequenceRange.end < 1001 / 30000);
    }
    assert.ok(result.plan.warnings.some((warning) => /sampled.*frame/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("sampled groups cover each word at every representable frame", async () => {
  const words = Array.from({ length: 12 }, (_, index) => ({
    text: `w${index}`, start: (1010 + index * 127) / 1000, end: (1010 + (index + 1) * 127) / 1000, confidence: 0.9,
  }));
  for (const frame of [{ value: "1", timescale: "24" }, { value: "1", timescale: "30" }, { value: "1001", timescale: "30000" }]) {
    const f = await fixture(words);
    try {
      f.snapshot.timeline.frameDuration = frame;
      const result = await planCaptionGroups({ ...f.request, maxWordsPerGroup: 2 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
      assert.equal(result.status, "available", JSON.stringify(result));
      if (result.status !== "available") continue;
      assert.ok(result.plan.warnings.some((warning) => /sampled.*frame/i.test(warning)));
      const groups = result.plan.groups;
      assert.deepEqual(groups.flatMap((group) => group.words.map((word) => word.wordIndex)), words.map((_, index) => index));
      const step = Number(frame.value) / Number(frame.timescale);
      for (let n = Math.floor(20 / step); n <= Math.ceil(24 / step); n++) {
        const time = n * step;
        const active = groups.filter((group) => time + 1e-9 >= group.sequenceRange.start && time < group.sequenceRange.end - 1e-9);
        assert.ok(active.length <= 1, `overlapping captions at frame ${n}`);
        for (const [index, word] of words.entries()) {
          if (time + 1e-9 >= 20 + word.start && time < 20 + word.end - 1e-9) {
            assert.ok(active[0]?.words.some((item) => item.wordIndex === index), `word ${index} missing at frame ${n}`);
          }
        }
      }
    } finally { await rm(f.dir, { recursive: true, force: true }); }
  }
});

test("regroups words when a different frame-safe boundary satisfies the format", async () => {
  const f = await fixture([{ text: "A", start: 1, end: 1.1, confidence: 0.9 }, { text: "B", start: 1.1, end: 1.19, confidence: 0.9 },
    { text: "C", start: 1.19, end: 1.25, confidence: 0.9 }, { text: "D", start: 1.3, end: 1.4, confidence: 0.9 }]);
  try {
    const result = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.deepEqual(result.plan.groups.map((group) => group.lines), [["A"], ["B C"], ["D"]]);
    assert.deepEqual(result.plan.groups.flatMap((group) => group.words.map((word) => word.sourceRange.start)), [1, 1.1, 1.19, 1.3]);
    assert.ok(result.plan.warnings.some((warning) => /regroup/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("an empty transcript is reported and never creates placeholder captions", async () => {
  const f = await fixture([]);
  try {
    const result = await planCaptionGroups({ ...f.request, emphasisWordIndices: [] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      assert.deepEqual(result.plan.groups, []);
      assert.ok(result.plan.warnings.some((warning) => /no.*words/i.test(warning)));
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("frame rounding is exposed alongside original word timing", async () => {
  const f = await fixture([{ text: "First", start: 1.01, end: 1.04, confidence: 0.9 }]);
  try {
    const result = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      const word = result.plan.groups[0]!.words[0]!;
      assert.notEqual(word.sequenceRange.start, word.frameAlignedRange.start);
      assert.ok(result.plan.warnings.some((warning) => /round/i.test(warning)));
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("caption planner is exported to runtime consumers", async () => {
  const runtime = await import("../../../packages/runtime/src/index.js");
  assert.equal(typeof (runtime as Record<string, unknown>).planCaptionGroups, "function");
});

test("caption planning fails closed if pinned bytes change between reads", async () => {
  const f = await fixture();
  try {
    const original = await f.artifacts.get(f.ref.artifactDigest);
    let reads = 0;
    const changed = { get: async () => ++reads === 1 ? original : Buffer.from("{}"), put: async () => {} };
    const result = await planCaptionGroups(f.request, f.ref, f.current, changed, verifyLocalMediaSource);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("reviewers can correct caption words without changing transcript evidence or timing", async () => {
  const f = await fixture();
  try {
    const original = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    const request = { ...f.request, wordCorrections: [{ wordIndex: 0, text: "Welcome" }] };
    const corrected = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(original.status, "available"); assert.equal(corrected.status, "available");
    if (original.status !== "available" || corrected.status !== "available") return;
    const oldWord = original.plan.groups[0]!.words[0]!; const newWord = corrected.plan.groups[0]!.words[0]!;
    assert.equal(newWord.text, "Welcome"); assert.equal(newWord.originalText, "Hello");
    assert.deepEqual(newWord.sourceRange, oldWord.sourceRange); assert.deepEqual(newWord.sequenceRange, oldWord.sequenceRange);
    assert.equal(corrected.plan.analysisRef.artifactDigest, f.ref.artifactDigest);
    assert.notEqual(corrected.plan.inputDigest, original.plan.inputDigest);
    assert.ok(corrected.plan.warnings.some((warning) => /correction.*review/i.test(warning)));
    assert.ok(corrected.plan.warnings.some((warning) => /confidence.*original/i.test(warning)));
    const regenerated = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.deepEqual(regenerated, original, "omitting a correction on regeneration uses unchanged ASR evidence");
    for (const wordCorrections of [[{ wordIndex: 99, text: "bad" }], [{ wordIndex: 0, text: "" }],
      [{ wordIndex: 0, text: "one" }, { wordIndex: 0, text: "two" }], [{ wordIndex: 0, text: "bad\ntext" }]]) {
      assert.notEqual((await planCaptionGroups({ ...f.request, wordCorrections }, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "available");
    }
    const trimmed = { ...f.snapshot.timeline.clips[0]!, sourceStart: 3, sourceStartTime: { value: "3", timescale: "1" }, duration: 1, durationTime: { value: "1", timescale: "1" } };
    const trimmedSnapshot = { ...f.snapshot, timeline: { ...f.snapshot.timeline, clips: [trimmed] } };
    const outside = await planCaptionGroups({ ...request, snapshot: trimmedSnapshot, emphasisWordIndices: [] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(outside.status, "unavailable");
    if (outside.status === "unavailable") assert.match(outside.reason, /corrected word.*outside/i);
    await writeFile(f.path, "changed source");
    assert.equal((await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("reviewed word omissions preserve pinned evidence and exclude only selected words", async () => {
  const f = await fixture();
  try {
    const before = await f.artifacts.get(f.ref.artifactDigest);
    const original = await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    const request = { ...f.request, omitWordIndices: [1] };
    const result = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(original.status, "available"); assert.equal(result.status, "available");
    if (original.status !== "available" || result.status !== "available") return;
    assert.deepEqual(result.plan.groups.flatMap((group) => group.words.map((word) => word.text)), ["Hello", "Again"]);
    assert.deepEqual(result.plan.omittedWords, [original.plan.groups[0]!.words[1]]);
    assert.equal(result.plan.analysisRef.artifactDigest, f.ref.artifactDigest);
    assert.notEqual(result.plan.inputDigest, original.plan.inputDigest);
    assert.ok(result.plan.warnings.some((warning) => /omission.*review/i.test(warning)));
    assert.deepEqual(await f.artifacts.get(f.ref.artifactDigest), before);
    assert.deepEqual(await planCaptionGroups(f.request, f.ref, f.current, f.artifacts, verifyLocalMediaSource), original);
    for (const omitWordIndices of [[1, 1], [-1], [99], [1.5]]) {
      assert.notEqual((await planCaptionGroups({ ...f.request, omitWordIndices }, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "available");
    }
    const conflicting = { ...request, wordCorrections: [{ wordIndex: 1, text: "corrected" }] };
    assert.notEqual((await planCaptionGroups(conflicting, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "available");
    const emphasized = { ...request, emphasisWordIndices: [1] };
    assert.notEqual((await planCaptionGroups(emphasized, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "available");
    await writeFile(f.path, "changed source");
    assert.equal((await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("omissions outside an occurrence fail and omitting every word proposes no titles", async () => {
  const f = await fixture();
  try {
    const all = await planCaptionGroups({ ...f.request, emphasisWordIndices: [], omitWordIndices: [0, 1, 2] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(all.status, "available");
    if (all.status === "available") {
      assert.deepEqual(all.plan.groups, []); assert.equal(all.plan.omittedWords?.length, 3);
      assert.ok(all.plan.warnings.some((warning) => /all mapped.*omitted/i.test(warning)));
    }
    const trimmed = { ...f.snapshot.timeline.clips[0]!, sourceStart: 3, sourceStartTime: { value: "3", timescale: "1" }, duration: 1, durationTime: { value: "1", timescale: "1" } };
    const snapshot = { ...f.snapshot, timeline: { ...f.snapshot.timeline, clips: [trimmed] } };
    const outside = await planCaptionGroups({ ...f.request, snapshot, emphasisWordIndices: [], omitWordIndices: [0] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(outside.status, "unavailable");
    if (outside.status === "unavailable") assert.match(outside.reason, /omitted word.*outside/i);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

const readability = { language: "en" as const, maxCharactersPerSecond: 10, minDurationSeconds: 1, minGapSeconds: 0.2 };

test("readability extends short cues on frame boundaries without changing the transcript or emphasis", async () => {
  const f = await fixture();
  try {
    const source = await f.artifacts.get(f.ref.artifactDigest);
    const result = await planCaptionGroups({ ...f.request, readability, maxCharsPerLine: 6 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const [first, second] = result.plan.groups;
    assert.deepEqual(first!.lines, ["Hello", "world."]);
    assert.equal(first!.sequenceRange.start, 21);
    assert.equal(first!.sequenceRange.end, 22.2);
    assert.equal(first!.readability?.originalRange.end, 22);
    assert.equal(first!.readability?.charactersPerSecond, 10);
    assert.deepEqual(first!.readability?.unmet, []);
    assert.equal(first!.emphasis[0]?.wordIndex, 0);
    assert.equal(second!.sequenceRange.end, 24);
    assert.ok(second!.readability?.reasons.some((reason) => /dwell/i.test(reason)));
    assert.deepEqual(result.plan.groups.flatMap((group) => group.words.map((word) => word.wordIndex)), [0, 1, 2]);
    assert.deepEqual(await f.artifacts.get(f.ref.artifactDigest), source);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("Japanese reflow can break one ASR phrase without losing characters or orphaning punctuation", async () => {
  const f = await fixture([{ text: "今日は、新しい機能です。", start: 1, end: 2, confidence: 0.98 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, readability: { ...readability, language: "ja" }, maxCharsPerLine: 7 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const cue = result.plan.groups[0]!;
    assert.equal(cue.lines.join(""), "今日は、新しい機能です。");
    assert.ok(cue.lines.length === 2 && cue.lines.every((line) => Array.from(line).length <= 7 && !/^[、。]/.test(line)));
    assert.equal(cue.words.length, 1);
    assert.equal(cue.words[0]?.text, "今日は、新しい機能です。");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("rapid speech retains every word and reports impossible dwell, speed and gap constraints at clip edges", async () => {
  const f = await fixture([{ text: "Fast.", start: 9.6, end: 9.8, confidence: 0.99 }, { text: "Again.", start: 9.8, end: 10, confidence: 0.95 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, readability, maxWordsPerGroup: 1 }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const [a, b] = result.plan.groups;
    assert.deepEqual(result.plan.groups.flatMap((cue) => cue.lines), ["Fast.", "Again."]);
    assert.ok(a!.sequenceRange.end <= b!.sequenceRange.start && b!.sequenceRange.end <= 30);
    assert.deepEqual(a!.readability?.unmet, ["minDurationSeconds", "maxCharactersPerSecond", "minGapSeconds"]);
    assert.ok(result.plan.warnings.some((warning) => /unmet/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("readability keeps rapid short phrases together when a separate cue cannot meet the requested gap", async () => {
  const f = await fixture([{ text: "Wait.", start: 1, end: 1.2, confidence: 0.95 }, { text: "Go!", start: 1.3, end: 1.6, confidence: 0.96 }]);
  try {
    const result = await planCaptionGroups({ ...f.request, readability }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.deepEqual(result.plan.groups.map((group) => group.lines), [["Wait. Go!"]]);
    assert.equal(result.plan.groups[0]!.sequenceRange.end, 22);
    assert.deepEqual(result.plan.groups[0]!.readability?.unmet, []);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a trimmed, reordered cue retains source identity and cannot extend beyond the new clip", async () => {
  const f = await fixture();
  try {
    const next = { ...revision, sequence: 2, id: "next" };
    const current = { ...f.current, revision: next };
    const ref = await pinAnalysisEvidence(f.index, f.artifacts, current, verifyLocalMediaSource);
    const trimmed = { ...f.snapshot.timeline.clips[0]!, start: 5, startTime: { value: "5", timescale: "1" },
      sourceStart: 1, sourceStartTime: { value: "1", timescale: "1" }, duration: 1, durationTime: { value: "1", timescale: "1" } };
    const snapshot = { ...f.snapshot, revision: next, timeline: { ...f.snapshot.timeline, clips: [trimmed] } };
    const request = { ...f.request, snapshot, revision: next, readability };
    assert.equal((await planCaptionGroups(request, f.ref, current, f.artifacts, verifyLocalMediaSource)).status, "unavailable");
    const result = await planCaptionGroups(request, ref, current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.equal(result.plan.groups[0]?.sequenceRange.start, 5);
    assert.equal(result.plan.groups[0]?.sequenceRange.end, 6);
    assert.equal(result.plan.groups[0]?.words[0]?.sourceRange.start, 1);
    assert.deepEqual(result.plan.groups[0]?.readability?.unmet, ["maxCharactersPerSecond"]);
    const impossible = await planCaptionGroups({ ...request, maxCharsPerLine: 3 }, ref, current, f.artifacts, verifyLocalMediaSource);
    assert.equal(impossible.status, "unavailable");
    assert.match(impossible.reason, /Hello/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

const inserted = { text: "missing words", sourceStartTime: { value: "22", timescale: "10" },
  sequenceStartTime: { value: "222", timescale: "10" }, durationTime: { value: "5", timescale: "10" },
  uncertaintySeconds: 0.1, reviewed: true as const };

test("reviewer-supplied caption gaps preserve model evidence and exact occurrence mapping", async () => {
  const f = await fixture([{ text: "Hello", start: 1, end: 2, confidence: 0.9 }, { text: "again", start: 3, end: 4, confidence: 0.7 }]);
  try {
    const evidence = await f.artifacts.get(f.ref.artifactDigest);
    const request = { ...f.request, insertions: [inserted] };
    const result = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.deepEqual(result.plan.groups.map((group) => group.lines), [["Hello"], ["missing words"], ["again"]]);
    const cue = result.plan.groups[1]!;
    assert.equal(cue.insertion?.origin, "reviewer");
    assert.equal(cue.insertion?.occurrenceId, request.occurrenceId);
    assert.equal(cue.insertion?.sourceDigest, f.source.sourceDigest);
    assert.equal(cue.insertion?.artifactDigest, f.ref.artifactDigest);
    assert.equal(cue.insertion?.uncertaintySeconds, 0.1);
    assert.deepEqual(cue.insertion?.sourceRange.startTime, inserted.sourceStartTime);
    assert.deepEqual(cue.sequenceRange.startTime, inserted.sequenceStartTime);
    assert.deepEqual(cue.sequenceRange.durationTime, inserted.durationTime);
    assert.deepEqual(cue.words, []);
    assert.ok(!("confidence" in cue.insertion!));
    assert.deepEqual(result.plan.groups.flatMap((group) => group.words.map((word) => word.wordIndex)), [0, 1]);
    for (const change of [{ text: "replacement" }, { durationTime: { value: "4", timescale: "10" } }, { uncertaintySeconds: 0.2 }]) {
      const revised = await planCaptionGroups({ ...request, insertions: [{ ...inserted, ...change }] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
      assert.equal(revised.status, "available");
      if (revised.status === "available") assert.notEqual(revised.plan.inputDigest, result.plan.inputDigest);
    }
    assert.deepEqual(await f.artifacts.get(f.ref.artifactDigest), evidence);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("unreviewed, ambiguous, stale, conflicting and cross-boundary manual captions fail closed", async () => {
  const f = await fixture();
  try {
    const span = (n: number) => ({ sourceStartTime: { value: String(n), timescale: "10" }, sequenceStartTime: { value: String(n + 200), timescale: "10" } });
    for (const change of [
      { text: "   " }, { text: "line\n\nthree" }, { text: "x".repeat(21) }, { reviewed: false }, { uncertaintySeconds: -1 },
      { sequenceStartTime: { value: "223", timescale: "10" } }, { durationTime: { value: "1", timescale: "20" } },
      { durationTime: { value: "0", timescale: "1" } }, span(10), span(98),
    ]) {
      const request = { ...f.request, insertions: [{ ...inserted, ...change } as typeof inserted] };
      const result = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
      assert.notEqual(result.status, "available", JSON.stringify(change));
    }
    const duplicate = await planCaptionGroups({ ...f.request, insertions: [inserted, inserted] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(duplicate.status, "unavailable");
    const omitted = await planCaptionGroups({ ...f.request, omitWordIndices: [1], insertions: [{ ...inserted, ...span(15) }] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(omitted.status, "unavailable");
    await writeFile(f.path, "changed source");
    const stale = await planCaptionGroups({ ...f.request, insertions: [inserted] }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(stale.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("reviewed insertion in a repeated trimmed occurrence preserves its own source offset even with no recognized words", async () => {
  const f = await fixture([]);
  try {
    const clip = { ...f.snapshot.timeline.clips[0]!, id: "repeat", start: 10, startTime: { value: "10", timescale: "1" },
      sourceStart: 2, sourceStartTime: { value: "2", timescale: "1" }, duration: 1, durationTime: { value: "1", timescale: "1" } };
    const snapshot = { ...f.snapshot, timeline: { ...f.snapshot.timeline, clips: [...f.snapshot.timeline.clips, clip] } };
    const request = { ...f.request, snapshot, occurrenceId: "repeat", emphasisWordIndices: [],
      insertions: [{ ...inserted, sequenceStartTime: { value: "102", timescale: "10" } }] };
    const result = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.equal(result.plan.groups.length, 1);
    assert.equal(result.plan.groups[0]!.insertion?.occurrenceId, "repeat");
    assert.equal(result.plan.groups[0]!.insertion?.sourceRange.start, 2.2);
    assert.equal(result.plan.groups[0]!.sequenceRange.start, 10.2);
    const wrong = await planCaptionGroups({ ...request, occurrenceId: "clip" }, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(wrong.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("readability protects reviewed insertion timing and reports unmet manual dwell", async () => {
  const f = await fixture();
  try {
    const request = { ...f.request, insertions: [inserted], readability: { ...readability, minDurationSeconds: 2, retimeExisting: true } };
    const result = await planCaptionGroups(request, f.ref, f.current, f.artifacts, verifyLocalMediaSource);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const [first, manual] = result.plan.groups;
    assert.ok(first!.sequenceRange.end <= 22.2);
    assert.deepEqual(manual!.sequenceRange, manual!.insertion!.sequenceRange);
    assert.equal(manual!.readability?.characters, 13);
    assert.ok(manual!.readability?.unmet.includes("minDurationSeconds"));
    assert.ok(manual!.readability?.reasons.some((reason) => /reviewed/i.test(reason)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
