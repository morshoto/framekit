import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptCreativeBrief, InMemorySemanticMediaIndexStore, InMemoryAnalysisArtifactStore, pinAnalysisEvidence, verifyLocalMediaSource, JsonCreativeBriefStore, type CreativeBrief, type MediaSourceIdentity } from "../../../packages/runtime/src/index.js";
import { createEditDecisionPlan, assertEditDecisionPlanCurrent } from "../../../packages/runtime/src/planning/edit-decision-plan.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "framekit-decision-"));
  const path = join(dir, "source.mov"); await writeFile(path, "source bytes");
  const source = { mediaId: "m", source: path, sourceDigest: createHash("sha256").update("source bytes").digest("hex"), mediaKind: "video" as const, duration: 10 };
  const revision = { id: "r1", sequence: 1, timestamp: "2026-01-01T00:00:00.000Z" };
  const provider = { id: "speech", provider: "fixture", version: "1", model: "model-v1", configurationDigest: "config-v1" };
  const speech = { coverageProvenance: "provider" as const, schemaVersion: 1 as const, mediaId: "m", sourceIdentity: source, revision, provider,
    requestedRange: { start: 0, end: 10 }, observedRange: { start: 0, end: 10 }, sourceTimebase: { value: "1", timescale: "1000" }, capability: "transcription-plus-vad" as const,
    words: [{ text: "Hello.", start: 1, end: 2, confidence: 0.98 }, { text: "Again", start: 4, end: 5, confidence: 0.96 }],
    vadSegments: [{ kind: "speech" as const, start: 1, end: 2 }, { kind: "speech" as const, start: 4, end: 5 }] };
  const record = { mediaId: "m", source: path, sourceIdentity: source, analysisRevision: revision, speech,
    semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
    analysis: [{ capability: "speech" as const, status: "analyzed" as const, provenance: { source, analyzer: provider, ranges: [{ start: 0, end: 10 }] } }] };
  const index = new InMemorySemanticMediaIndexStore(); await index.save(record);
  const artifacts = new InMemoryAnalysisArtifactStore();
  const speechContext = { kind: "speech" as const, source, provider, revision, range: { start: 0, end: 10 } };
  const vadContext = { ...speechContext, kind: "vad" as const };
  const speechRef = await pinAnalysisEvidence(index, artifacts, speechContext, verifyLocalMediaSource);
  const vadRef = await pinAnalysisEvidence(index, artifacts, vadContext, verifyLocalMediaSource);
  const snapshot = { projectId: "p", projectName: "P", revision, media: [source], timeline: { id: "t", name: "T", duration: 10, frameDuration: { value: "1", timescale: "10" },
    clips: [{ id: "clip", mediaId: "m", name: "Interview", start: 0, duration: 10, sourceStart: 0, sourceStartTime: { value: "0", timescale: "1" }, startTime: { value: "0", timescale: "1" }, durationTime: { value: "10", timescale: "1" }, track: 1 }], storyElements: [], captions: [], markers: [] } };
  const brief: CreativeBrief = { schemaVersion: 1, id: "b", version: 1, purpose: { kind: "specified", value: "interview" }, audience: { kind: "no-preference" }, durationSeconds: { min: 5, max: 10 }, aspectRatio: "9:16", theme: "natural", visualDirection: "natural", requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: { kind: "specified", value: "preserve" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "basic" }, inferences: [], reviewPrompts: [] };
  const briefStore = new JsonCreativeBriefStore(join(dir, "brief.json"), async (_binding, operation) => operation({} as import("@framekit/runtime").ProjectStore));
  const draft = await briefStore.create("p", brief);
  await briefStore.accept("p", draft.digest, (publish) => publish(), { sequenceId: "t", revision, timelineDigest: "a".repeat(64) });
  const request = { snapshot, projectId: "p", timelineId: "t", revision, occurrenceId: "clip", brief, accepted: acceptCreativeBrief(brief), speechRef, vadRef, speechContext, vadContext,
    caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2, emphasisWordIndices: [] },
    music: { occurrenceId: "music", placement: { start: 0, end: 5 }, targetLane: -1, context: { speech: "present" as const, audioEvidence: "unavailable" as const }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
  return { dir, path, request, artifacts, index, record, briefStore, draft };
}

test("integrates verified speech cuts, captions and explicit music omission without mutation", async () => {
  const f = await fixture();
  try {
    const before = structuredClone(f.request.snapshot);
    const result = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.deepEqual(f.request.snapshot, before);
    assert.equal(result.plan.reviewRequired, true);
    assert.equal(result.plan.source.sourceDigest, f.request.speechContext.source.sourceDigest);
    assert.ok(result.plan.decisions.some((item) => item.kind === "cut"));
    assert.ok(result.plan.decisions.some((item) => item.kind === "caption"));
    assert.ok(result.plan.decisions.some((item) => item.kind === "music-omission"));
    assert.ok(result.plan.decisions.filter((item) => item.kind !== "music-omission").every((item) => item.support === "unavailable"));
    assert.deepEqual(await assertEditDecisionPlanCurrent(f.request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore), { status: "current" });
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("decision plan does not treat existing music as an omission", async () => {
  const f = await fixture();
  try {
    const existing = { ...f.request.snapshot.timeline.clips[0]!, id: "existing-bed", role: "music" as const, track: 2 };
    const request = { ...f.request, snapshot: { ...f.request.snapshot, timeline: { ...f.request.snapshot.timeline, clips: [...f.request.snapshot.timeline.clips, existing] } } };
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.equal(result.plan.decisions.some((item) => item.kind === "music-omission"), false);
    const music = result.plan.decisions.find((item) => item.kind === "music-proposal");
    assert.equal(music?.support, "unavailable");
    assert.ok(result.plan.warnings.some((warning) => /existing-bed/.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("music overlap is derived from pinned VAD instead of caller speech context", async () => {
  const f = await fixture();
  try {
    const music = { mediaId: "music", source: "music.wav", sourceDigest: "sha256:music", mediaKind: "audio" as const, duration: 10 };
    const brief = { ...f.request.brief, musicPolicy: { kind: "specified" as const, value: "background" } };
    const store = new JsonCreativeBriefStore(join(f.dir, "music-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const request = { ...f.request, brief, accepted: acceptCreativeBrief(brief), snapshot: { ...f.request.snapshot, media: [...f.request.snapshot.media, music] },
      music: { ...f.request.music, music, gainDb: -18, context: { speech: "absent" as const, audioEvidence: "unavailable" as const },
        speechMapping: { occurrenceId: "other", mediaId: "m", revision: f.request.revision, sourceRange: { start: 0, end: 10 }, sequenceRange: { start: 0, end: 10 },
          sourceTimebase: { value: "1", timescale: "1000" }, sequenceFrameDuration: { value: "1", timescale: "10" }, capability: "transcription-only" as const, words: [] },
        capabilities: { ...f.request.music.capabilities, staticMusicPreview: true } } };
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const musicDecision = result.plan.decisions.find((decision) => decision.kind === "music-proposal");
    assert.equal(musicDecision?.kind, "music-proposal");
    if (musicDecision?.kind !== "music-proposal") return;
    assert.deepEqual(musicDecision.vadRef, request.vadRef);
    assert.deepEqual(musicDecision.musicPlan.dialogueProtection?.speechOverlap, {
      occurrenceId: "clip", coverage: "complete", ranges: [{ start: 1, end: 2 }, { start: 4, end: 5 }], verification: "unverified",
    });
    assert.ok(result.plan.warnings.some((warning) => /pinned.*vad/i.test(warning)));
    const altered = structuredClone(result.plan);
    const alteredMusic = altered.decisions.find((decision) => decision.kind === "music-proposal");
    if (alteredMusic?.kind !== "music-proposal") throw new Error("missing music proposal");
    alteredMusic.musicPlan.dialogueProtection!.speechOverlap!.ranges[0]!.start = 1.5;
    assert.equal((await assertEditDecisionPlanCurrent(request, altered, f.artifacts, verifyLocalMediaSource, store)).status, "stale");
    await writeFile(f.path, "changed speech source");
    assert.equal((await assertEditDecisionPlanCurrent(request, result.plan, f.artifacts, verifyLocalMediaSource, store)).status, "stale");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("planning binds the request before asynchronous brief reads", async () => {
  const f = await fixture();
  try {
    const expected = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(expected.status, "available");
    const request = structuredClone(f.request);
    const store = Object.create(f.briefStore) as typeof f.briefStore;
    store.read = async (projectId) => {
      const result = await f.briefStore.read(projectId);
      request.caption.maxWordsPerGroup = 1;
      return result;
    };
    assert.deepEqual(await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, store), expected);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("plan validation cannot be changed from stale to current during verification", async () => {
  const f = await fixture();
  try {
    const result = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const stale = structuredClone(result.plan);
    stale.planDigest = "sha256:stale";
    const checked = await assertEditDecisionPlanCurrent(f.request, stale, f.artifacts, async (source) => {
      stale.planDigest = result.plan.planDigest;
      await verifyLocalMediaSource(source);
    }, f.briefStore);
    assert.equal(checked.status, "stale");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("integrated plans explain withheld speech candidates", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, words: [f.record.speech.words[0]!, { ...f.record.speech.words[1]!, confidence: 0.71 }] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const result = await createEditDecisionPlan({ ...f.request, speechRef, vadRef }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.equal(result.plan.decisions.some((decision) => decision.kind === "cut"), false);
    assert.ok(result.plan.warnings.some((warning) => /confidence.*review/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("changes to the approved brief, target, source or evidence reject the plan", async () => {
  const f = await fixture();
  try {
    const result = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available"); if (result.status !== "available") return;
    const changedBrief = { ...f.request, brief: { ...f.request.brief, theme: "changed" } };
    assert.notEqual((await assertEditDecisionPlanCurrent(changedBrief, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
    const changedTarget = { ...f.request, timelineId: "other" };
    assert.notEqual((await assertEditDecisionPlanCurrent(changedTarget, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
    await f.briefStore.revise("p", f.draft.digest, { ...f.request.brief, theme: "newly revised" });
    assert.notEqual((await assertEditDecisionPlanCurrent(f.request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
    await writeFile(f.path, "replacement");
    assert.notEqual((await assertEditDecisionPlanCurrent(f.request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("caption omission follows the accepted brief and ambiguous preferences remain explicit", async () => {
  const f = await fixture();
  try {
    const noCaptions = { ...f.request.brief, captionPolicy: { kind: "specified" as const, value: "none" } };
    const noCaptionStore = new JsonCreativeBriefStore(join(f.dir, "no-caption.json"));
    const noCaptionDraft = await noCaptionStore.create("p", noCaptions); await noCaptionStore.accept("p", noCaptionDraft.digest);
    const result = await createEditDecisionPlan({ ...f.request, brief: noCaptions, accepted: acceptCreativeBrief(noCaptions) }, f.artifacts, verifyLocalMediaSource, noCaptionStore);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      assert.equal(result.plan.decisions.some((item) => item.kind === "caption"), false);
      assert.ok(result.plan.decisions.some((item) => item.kind === "caption-omission"));
    }
    const unspecified = { ...f.request.brief, captionPolicy: { kind: "no-preference" as const } };
    const unspecifiedStore = new JsonCreativeBriefStore(join(f.dir, "unspecified.json"));
    const unspecifiedDraft = await unspecifiedStore.create("p", unspecified); await unspecifiedStore.accept("p", unspecifiedDraft.digest);
    const uncertain = await createEditDecisionPlan({ ...f.request, brief: unspecified, accepted: acceptCreativeBrief(unspecified) }, f.artifacts, verifyLocalMediaSource, unspecifiedStore);
    assert.equal(uncertain.status, "available");
    if (uncertain.status === "available") assert.ok(uncertain.plan.decisions.some((item) => item.kind === "caption-clarification"));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("mismatched speech and VAD artifacts cannot be combined into one plan", async () => {
  const f = await fixture();
  try {
    const changedRecord = { ...f.record, speech: { ...f.record.speech, words: [{ ...f.record.speech.words[0]!, text: "Different." }, f.record.speech.words[1]!] } };
    await f.index.save(changedRecord);
    const changed = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    assert.notEqual(changed.artifactDigest, f.request.speechRef.artifactDigest);
    const result = await createEditDecisionPlan({ ...f.request, vadRef: changed }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("missing optional evidence stays explicit without inventing cuts or captions", async () => {
  const f = await fixture();
  try {
    const noSpeech = { ...f.request, speechRef: undefined, speechContext: undefined, vadRef: undefined, vadContext: undefined };
    const result = await createEditDecisionPlan(noSpeech, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      assert.ok(result.plan.decisions.some((item) => item.kind === "cut-unavailable"));
      assert.ok(result.plan.decisions.some((item) => item.kind === "caption-unavailable"));
      assert.ok(result.plan.decisions.some((item) => item.kind === "music-omission"));
      assert.equal(result.plan.decisions.some((item) => item.kind === "cut" || item.kind === "caption"), false);
    }
    const incompletePair = { ...f.request, vadContext: undefined };
    assert.equal((await createEditDecisionPlan(incompletePair, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("music proposal preserves the requested source, range and gain without claiming native support", async () => {
  const f = await fixture();
  try {
    const music = { mediaId: "music", source: "music.wav", sourceDigest: "sha256:music", mediaKind: "audio" as const, duration: 10 };
    const snapshot = { ...f.request.snapshot, media: [...f.request.snapshot.media, music] };
    const musicBrief = { ...f.request.brief, musicPolicy: { kind: "specified" as const, value: "background" } };
    const request = { ...f.request, snapshot, brief: musicBrief, accepted: acceptCreativeBrief(musicBrief), music: { ...f.request.music, music, gainDb: -18, capabilities: { ...f.request.music.capabilities, staticMusicPreview: true } } };
    const musicStore = new JsonCreativeBriefStore(join(f.dir, "music.json"));
    const musicDraft = await musicStore.create("p", musicBrief); await musicStore.accept("p", musicDraft.digest);
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, musicStore);
    assert.equal(result.status, "available");
    if (result.status === "available") {
      const decision = result.plan.decisions.find((item) => item.kind === "music-proposal");
      assert.equal(decision?.kind, "music-proposal");
      if (decision?.kind === "music-proposal") {
        assert.equal(decision.support, "unavailable");
        assert.equal(decision.musicPlan.placement?.sourceDigest, music.sourceDigest);
        assert.equal(decision.musicPlan.placement?.gainDb, -18);
        assert.deepEqual(decision.range, { start: 0, end: 5 });
      }
      const tampered = structuredClone(result.plan); tampered.planDigest = "sha256:tampered";
      assert.equal((await assertEditDecisionPlanCurrent(request, tampered, f.artifacts, verifyLocalMediaSource, musicStore)).status, "stale");
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("unsupported nonzero frame-grid origin cannot produce a plan", async () => {
  const f = await fixture();
  try {
    const snapshot = { ...f.request.snapshot, timeline: { ...f.request.snapshot.timeline, frameGridOrigin: { value: "1", timescale: "20" } } };
    const brief = { ...f.request.brief, captionPolicy: { kind: "specified" as const, value: "none" } };
    const noCaptionStore = new JsonCreativeBriefStore(join(f.dir, "no-caption-origin.json"));
    const noCaptionDraft = await noCaptionStore.create("p", brief); await noCaptionStore.accept("p", noCaptionDraft.digest);
    const result = await createEditDecisionPlan({ ...f.request, snapshot, brief, accepted: acceptCreativeBrief(brief) }, f.artifacts, verifyLocalMediaSource, noCaptionStore);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("edit decision planning is exposed through the runtime package", async () => {
  const runtime = await import("../../../packages/runtime/src/index.js");
  assert.equal(typeof (runtime as Record<string, unknown>).createEditDecisionPlan, "function");
  assert.equal(typeof (runtime as Record<string, unknown>).assertEditDecisionPlanCurrent, "function");
});


test("unbound audio context is explicitly marked unverified", async () => {
  const f = await fixture();
  try {
    const request = { ...f.request, music: { ...f.request.music, context: { speech: "present" as const, audioEvidence: "available" as const } } };
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status === "available") assert.ok(result.plan.warnings.some((warning) => /audio.*unverified/i.test(warning)));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("brief acceptance is rechecked after asynchronous evidence reads", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const reviseDuringRead = async (source: MediaSourceIdentity) => {
      await verifyLocalMediaSource(source);
      if (++calls === 2) await f.briefStore.revise("p", f.draft.digest, { ...f.request.brief, theme: "changed during planning" });
    };
    const result = await createEditDecisionPlan(f.request, f.artifacts, reviseDuringRead, f.briefStore);
    assert.equal(result.status, "unavailable");
    assert.equal((await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, undefined as never)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("decision planning rejects stale brief coverage even for unselected sources", async () => {
  const f = await fixture();
  try {
    const extra = { mediaId: "other", source: "other.mov", sourceDigest: "b".repeat(64), mediaKind: "video" as const, duration: 10 };
    const brief = { ...f.request.brief, requiredContent: ["intro"], sourceCoverage: [{ requirement: "intro", sourceId: "other", sourceDigest: "a".repeat(64), start: 0, end: 5 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "coverage.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const result = await createEditDecisionPlan({ ...f.request, brief, accepted: acceptCreativeBrief(brief), snapshot: { ...f.request.snapshot, media: [...f.request.snapshot.media, extra] } }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "unavailable");
    assert.match(result.reason, /COVERAGE/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("decision planning verifies bytes of every brief-covered source", async () => {
  const f = await fixture();
  try {
    const path = join(f.dir, "other.mov"); await writeFile(path, "original");
    const extra = { mediaId: "other", source: path, sourceDigest: createHash("sha256").update("original").digest("hex"), mediaKind: "video" as const, duration: 10 };
    const brief = { ...f.request.brief, requiredContent: ["intro"], sourceCoverage: [{ requirement: "intro", sourceId: "other", sourceDigest: extra.sourceDigest, start: 0, end: 5 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "coverage-bytes.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const input = { ...f.request, brief, accepted: acceptCreativeBrief(brief), snapshot: { ...f.request.snapshot, media: [...f.request.snapshot.media, extra] } };
    assert.equal((await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, store)).status, "available");
    let checks = 0;
    const changeBetweenChecks = async (source: MediaSourceIdentity) => {
      if (source.mediaId === "other" && ++checks === 2) await writeFile(path, "changed");
      await verifyLocalMediaSource(source);
    };
    assert.equal((await createEditDecisionPlan(input, f.artifacts, changeBetweenChecks, store)).status, "unavailable");
    assert.equal(checks, 2);
    await writeFile(path, "changed");
    assert.equal((await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, store)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("music decisions retain verified source audio evidence and reject changed artifacts", async () => {
  const f = await fixture();
  try {
    const source = f.request.snapshot.media[0]!;
    const revision = f.request.revision;
    const provider = { id: "audio", provider: "fixture", version: "1", configurationDigest: "audio-config" };
    const range = { start: 0, end: 10 };
    const context = { kind: "audio" as const, source, provider, revision, range };
    const index = new InMemorySemanticMediaIndexStore();
    await index.save({ mediaId: source.mediaId, source: source.source, sourceIdentity: source, analysisRevision: revision,
      semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
      analysis: [{ capability: "audio", status: "analyzed", provenance: { source, analyzer: provider, ranges: [range] } }],
      audio: { coverageProvenance: "provider", mediaId: source.mediaId, sourceIdentity: source, revision, provider, requestedRange: range, measuredRange: range, integratedLufs: -20, truePeakDb: -2, silenceMs: 10, valid: true } });
    const audioRef = await pinAnalysisEvidence(index, f.artifacts, context, verifyLocalMediaSource);
    const input = { ...f.request, audioRef, audioContext: context, music: { ...f.request.music, context: { speech: "present" as const, audioEvidence: "available" as const } } };
    const result = await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const music = result.plan.decisions.find((decision) => decision.kind === "music-omission");
    assert.deepEqual(music && "audioRef" in music ? music.audioRef : undefined, audioRef);
    assert.ok(result.plan.warnings.some((warning) => /mix|audib/i.test(warning)));
    const missing = new InMemoryAnalysisArtifactStore();
    assert.equal((await createEditDecisionPlan(input, missing, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    let reads = 0;
    const changingArtifacts = { put: f.artifacts.put.bind(f.artifacts), get: async (digest: string) => {
      if (digest === audioRef.artifactDigest && ++reads === 2) return Buffer.from("tampered");
      return f.artifacts.get(digest);
    } };
    assert.equal((await createEditDecisionPlan(input, changingArtifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    assert.equal(reads, 2);
    const partial = { ...input, audioContext: { ...context, range: { start: 1, end: 9 } } };
    assert.equal((await createEditDecisionPlan(partial, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const wrongRevision = { ...input, audioContext: { ...context, revision: { ...revision, sequence: 2 } } };
    assert.equal((await createEditDecisionPlan(wrongRevision, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const missingPair = { ...input, audioContext: undefined };
    assert.equal((await createEditDecisionPlan(missingPair, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext,
      vadContext: _vadContext, audioContext: _audioContext, speechRef: _speechRef, vadRef: _vadRef, ...audioInput } = input;
    const common = { readProject: async () => structuredClone(f.request.snapshot), storeForProject: () => f.briefStore,
      index, verifySource: verifyLocalMediaSource, currentProvider: () => provider };
    const planned = await new HeadlessDecisionPlanService({ ...common, artifacts: f.artifacts }).plan(audioInput);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    let audioReads = 0;
    const racing = { put: f.artifacts.put.bind(f.artifacts), get: async (digest: string) => {
      const bytes = await f.artifacts.get(digest);
      if (digest === audioRef.artifactDigest && ++audioReads === 2) {
        const record = await index.load(source);
        await index.save({ ...record!, audio: { ...record!.audio!, integratedLufs: -10 } });
      }
      return bytes;
    } };
    const service = new HeadlessDecisionPlanService({ ...common, artifacts: racing });
    await assert.rejects(service.recheckEvidence(audioInput, planned.plan), /ANALYSIS_STALE/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless decision service loads current project and brief and rejects project drift", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    let snapshot = structuredClone(f.request.snapshot);
    const service = new HeadlessDecisionPlanService({
      readProject: async () => structuredClone(snapshot),
      storeForProject: () => f.briefStore,
      artifacts: f.artifacts,
      index: f.index,
      currentProvider: () => f.request.speechContext.provider,
      verifySource: verifyLocalMediaSource,
    });
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext, vadContext, ...input } = f.request;
    const result = await service.plan(input);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    await service.recheckEvidence(input, result.plan);
    await writeFile(f.path, "changed after edit");
    await assert.rejects(service.recheckEvidence(input, result.plan), /MEDIA_CHANGED/);
    await writeFile(f.path, "source bytes");
    const uncertain = await service.executeAcceptedPlan(input, result.plan.planDigest, async () => {
      await writeFile(f.path, "changed after commit");
      return { undoId: "undo-fixture" };
    }, async () => {});
    assert.equal(uncertain.status, "applied-unverified");
    assert.equal(uncertain.edit.undoId, "undo-fixture");
    await writeFile(f.path, "source bytes");
    const drifted = await service.executeAcceptedPlan(input, result.plan.planDigest, async () => ({ undoId: "undo-drift" }), async () => { throw new Error("readback mismatch"); });
    assert.equal(drifted.status, "applied-unverified");
    assert.equal(drifted.edit.undoId, "undo-drift");
    let readbacks = 0;
    const laterDrift = await service.executeAcceptedPlan(input, result.plan.planDigest, async () => ({ undoId: "undo-late-drift" }), async () => {
      if (++readbacks === 2) throw new Error("readback changed during evidence checks");
    });
    assert.equal(laterDrift.status, "applied-unverified");
    assert.equal(laterDrift.edit.undoId, "undo-late-drift");
    assert.equal(readbacks, 2);
    await assert.rejects(service.executeAcceptedPlan(input, result.plan.planDigest, async () => { throw new Error("before commit"); }, async () => {}), /before commit/);
    const { AgentVideoRuntime } = await import("../../../packages/runtime/src/index.js");
    const { InMemoryEditorAdapter } = await import("../../../packages/testkit/src/index.js");
    const { createMcpServer } = await import("../../../apps/mcp-server/src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createMcpServer(new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture", projectName: "Fixture", timelineId: "t", timelineName: "Main", clips: [] })), { headlessDecisionPlans: service });
    const client = new Client({ name: "decision-test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st); await client.connect(ct);
      const response = await client.callTool({ name: "headless.decision.plan", arguments: input });
      assert.notEqual(response.isError, true);
      const result = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      assert.equal(result.status, "available");
      assert.equal(result.plan.reviewRequired, true);
      assert.ok(result.plan.decisions.every((decision: { support: string }) => decision.support === "unavailable" || decision.support === "no-op"));
      const correctedInput = { ...input, caption: { ...input.caption, wordCorrections: [{ wordIndex: 0, text: "Welcome" }] } };
      const correctedResponse = await client.callTool({ name: "headless.decision.plan", arguments: correctedInput });
      assert.notEqual(correctedResponse.isError, true);
      const corrected = JSON.parse((correctedResponse.content as Array<{ text: string }>)[0]!.text);
      assert.equal(corrected.status, "available");
      const caption = corrected.plan.decisions.find((decision: { kind: string }) => decision.kind === "caption");
      assert.equal(caption.group.words[0].text, "Welcome"); assert.equal(caption.group.words[0].originalText, "Hello.");
      assert.notEqual(corrected.plan.planDigest, result.plan.planDigest);
      const omittedInput = { ...input, caption: { ...input.caption, omitWordIndices: [0] } };
      const omittedResponse = await client.callTool({ name: "headless.decision.plan", arguments: omittedInput });
      assert.notEqual(omittedResponse.isError, true, JSON.stringify(omittedResponse));
      const omitted = JSON.parse((omittedResponse.content as Array<{ text: string }>)[0]!.text);
      assert.equal(omitted.status, "available");
      const omittedWord = omitted.plan.decisions.find((decision: { kind: string }) => decision.kind === "caption-word-omission");
      assert.equal(omittedWord.word.text, "Hello."); assert.equal(omittedWord.word.wordIndex, 0);
      assert.notEqual(omitted.plan.planDigest, result.plan.planDigest);
    } finally { await client.close(); await server.close(); }
    const evidenceBound = new HeadlessDecisionPlanService({ readProject: async () => structuredClone(snapshot),
      storeForProject: () => f.briefStore, artifacts: f.artifacts, verifySource: verifyLocalMediaSource, index: f.index, currentProvider: () => f.request.speechContext.provider });
    await f.index.save({ ...f.record, audio: { integratedLufs: -20, truePeakDb: -2, silenceMs: 10 } });
    assert.equal((await evidenceBound.plan(input)).status, "available");
    await f.index.save({ ...f.record, speech: { ...f.record.speech, words: [{ text: "changed", start: 1, end: 2, confidence: 0.98 }] } });
    assert.equal((await evidenceBound.plan(input)).status, "unavailable");
    await f.index.save(f.record);
    let evidenceReads = 0;
    const changingEvidence = new HeadlessDecisionPlanService({ readProject: async () => {
      if (++evidenceReads === 2) await f.index.save({ ...f.record, speech: { ...f.record.speech, words: [] } });
      return structuredClone(snapshot);
    }, storeForProject: () => f.briefStore, artifacts: f.artifacts, verifySource: verifyLocalMediaSource, index: f.index, currentProvider: () => f.request.speechContext.provider });
    assert.equal((await changingEvidence.plan(input)).status, "unavailable");
    await f.index.save(f.record);
    const racing = new HeadlessDecisionPlanService({ readProject: async () => {
      const observed = structuredClone(snapshot);
      snapshot = { ...snapshot, revision: { ...snapshot.revision, sequence: 2 } };
      return observed;
    }, storeForProject: () => f.briefStore, artifacts: f.artifacts, index: f.index, verifySource: verifyLocalMediaSource, currentProvider: () => f.request.speechContext.provider });
    const stale = await racing.plan(input);
    assert.equal(stale.status, "unavailable");
    assert.match(stale.reason, /STALE/);
    snapshot = structuredClone(f.request.snapshot);
    let reads = 0;
    const briefRace = new HeadlessDecisionPlanService({ readProject: async () => {
      if (++reads === 2) await f.briefStore.revise("p", f.draft.digest, { ...f.request.brief, theme: "changed" });
      return structuredClone(snapshot);
    }, storeForProject: () => f.briefStore, artifacts: f.artifacts, index: f.index, verifySource: verifyLocalMediaSource, currentProvider: () => f.request.speechContext.provider });
    assert.equal((await briefRace.plan(input)).status, "unavailable");
    snapshot = structuredClone(f.request.snapshot);
    assert.equal((await service.plan(input)).status, "unavailable");
    assert.deepEqual(f.request.speechContext, speechContext);
    assert.deepEqual(f.request.vadContext, vadContext);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("caption corrections are not silently dropped when captions lack evidence or are omitted", async () => {
  const f = await fixture();
  try {
    const caption = { ...f.request.caption, wordCorrections: [{ wordIndex: 0, text: "Welcome" }] };
    const withoutSpeech = { ...f.request, caption, speechRef: undefined, speechContext: undefined };
    const missing = await createEditDecisionPlan(withoutSpeech, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(missing.status, "unavailable");
    if (missing.status === "unavailable") assert.match(missing.reason, /correction/i);
    const brief = { ...f.request.brief, captionPolicy: { kind: "specified" as const, value: "none" } };
    const store = new JsonCreativeBriefStore(join(f.dir, "omit-corrections.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const omitted = await createEditDecisionPlan({ ...f.request, brief, accepted: acceptCreativeBrief(brief), caption }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(omitted.status, "unavailable");
    if (omitted.status === "unavailable") assert.match(omitted.reason, /correction/i);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("native cut handoff binds the current plan and rejects changed target and evidence", async () => {
  const { prepareNativeCutHandoff } = await import("../../../packages/runtime/src/planning/native-plan-handoff.js");
  const f = await fixture();
  try {
    const result = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available"); if (result.status !== "available") return;
    const index = result.plan.decisions.findIndex((item) => item.kind === "cut");
    assert.ok(index >= 0);
    const target = { libraryId: "library", eventId: "event", projectId: "p", sequenceId: "t" };
    const proposal = await prepareNativeCutHandoff(f.request, result.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(proposal.status, "proposed");
    if (proposal.status !== "proposed") return;
    assert.equal(proposal.operation.type, "delete-range");
    assert.equal(proposal.planDigest, result.plan.planDigest);
    assert.equal(proposal.target.libraryId, "library");
    assert.equal(proposal.authorization, "not-authorized");
    const cut = result.plan.decisions[index]!;
    assert.equal(cut.kind, "cut");
    if (cut.kind !== "cut") return;
    assert.deepEqual(proposal.sourceRange, cut.candidate.sourceRange);
    assert.deepEqual(proposal.operation.start, cut.range.startTime);
    const repeated = await prepareNativeCutHandoff(f.request, result.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(repeated.status, "proposed");
    if (repeated.status === "proposed") assert.equal(repeated.operationId, proposal.operationId);
    const differentLibrary = await prepareNativeCutHandoff(f.request, result.plan, index, { ...target, libraryId: "other" }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(differentLibrary.status, "proposed");
    if (differentLibrary.status === "proposed") assert.notEqual(differentLibrary.operationId, proposal.operationId);
    assert.notEqual((await prepareNativeCutHandoff(f.request, result.plan, index, { ...target, sequenceId: "other" }, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "proposed");
    const changed = structuredClone(result.plan); changed.decisions.splice(index, 1);
    assert.notEqual((await prepareNativeCutHandoff(f.request, changed, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "proposed");
    const unavailableArtifacts = { put: f.artifacts.put.bind(f.artifacts), get: async () => undefined };
    assert.equal((await prepareNativeCutHandoff(f.request, result.plan, index, target, unavailableArtifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const tamperedArtifacts = { put: f.artifacts.put.bind(f.artifacts), get: async () => new Uint8Array([1, 2, 3]) };
    assert.equal((await prepareNativeCutHandoff(f.request, result.plan, index, target, tamperedArtifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const staleRevision = structuredClone(f.request);
    staleRevision.revision.id = "stale";
    assert.equal((await prepareNativeCutHandoff(staleRevision, result.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const changedProvider = structuredClone(f.request);
    changedProvider.speechContext.provider.model = "different-model";
    assert.equal((await prepareNativeCutHandoff(changedProvider, result.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    await writeFile(f.path, "changed source");
    assert.notEqual((await prepareNativeCutHandoff(f.request, result.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "proposed");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("native cut handoff snapshots inputs and excludes non-cut decisions", async () => {
  const { prepareNativeCutHandoff } = await import("../../../packages/runtime/src/planning/native-plan-handoff.js");
  const f = await fixture();
  try {
    const result = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available"); if (result.status !== "available") return;
    const index = result.plan.decisions.findIndex((item) => item.kind === "cut");
    const captionIndex = result.plan.decisions.findIndex((item) => item.kind === "caption");
    const target = { libraryId: "library", eventId: "event", projectId: "p", sequenceId: "t" };
    assert.equal((await prepareNativeCutHandoff(f.request, result.plan, captionIndex, target, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
    const pending = prepareNativeCutHandoff(f.request, result.plan, index, target, f.artifacts, async (source) => {
      target.libraryId = "changed";
      result.plan.planDigest = "changed";
      await verifyLocalMediaSource(source);
    }, f.briefStore);
    const proposal = await pending;
    assert.equal(proposal.status, "proposed");
    if (proposal.status === "proposed") {
      assert.equal(proposal.target.libraryId, "library");
      assert.notEqual(proposal.planDigest, "changed");
      assert.match(proposal.operationId, /^sha256:[a-f0-9]{64}$/);
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("native cut proposal revalidation detects changed operation, target and evidence", async () => {
  const { prepareNativeCutHandoff, assertNativeCutHandoffCurrent } = await import("../../../packages/runtime/src/planning/native-plan-handoff.js");
  const f = await fixture();
  try {
    const planned = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    const index = planned.plan.decisions.findIndex((item) => item.kind === "cut");
    const target = { libraryId: "library", eventId: "event", projectId: "p", sequenceId: "t" };
    const proposal = await prepareNativeCutHandoff(f.request, planned.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(proposal.status, "proposed"); if (proposal.status !== "proposed") return;
    assert.equal((await assertNativeCutHandoffCurrent(f.request, planned.plan, index, target, proposal, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
    const changed = structuredClone(proposal); changed.operation.end.value = "999";
    assert.equal((await assertNativeCutHandoffCurrent(f.request, planned.plan, index, target, changed, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
    const changedSourceRange = structuredClone(proposal); changedSourceRange.sourceRange.start = 0;
    assert.equal((await assertNativeCutHandoffCurrent(f.request, planned.plan, index, target, changedSourceRange, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
    const changedWhileChecking = structuredClone(proposal); changedWhileChecking.operation.end.value = "999";
    const checked = await assertNativeCutHandoffCurrent(f.request, planned.plan, index, target, changedWhileChecking, f.artifacts, async (source) => {
      changedWhileChecking.operation.end.value = proposal.operation.end.value;
      await verifyLocalMediaSource(source);
    }, f.briefStore);
    assert.equal(checked.status, "stale");
    assert.equal((await assertNativeCutHandoffCurrent(f.request, planned.plan, index, { ...target, libraryId: "other" }, proposal, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
    await writeFile(f.path, "changed source");
    assert.equal((await assertNativeCutHandoffCurrent(f.request, planned.plan, index, target, proposal, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("native range preview requires matching target, revision, range and live token", async () => {
  const { prepareNativeCutHandoff, checkNativeCutPreview } = await import("../../../packages/runtime/src/planning/native-plan-handoff.js");
  const { subtractRationalTimes } = await import("../../../packages/runtime/src/timeline/rational-time.js");
  const f = await fixture();
  try {
    const planned = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    const index = planned.plan.decisions.findIndex((item) => item.kind === "cut");
    const target = { libraryId: "library", eventId: "event", projectId: "p", sequenceId: "t" };
    const proposal = await prepareNativeCutHandoff(f.request, planned.plan, index, target, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(proposal.status, "proposed"); if (proposal.status !== "proposed") return;
    const observed = { ...target, revision: "r1", targetIdentity: "native-clip", sequenceStart: { value: "0", timescale: "1" }, sequenceDuration: { value: "10", timescale: "1" } };
    const removed = subtractRationalTimes(proposal.operation.end, proposal.operation.start);
    const preview = { previewToken: "token", operation: "delete-range", range: { start: proposal.operation.start, end: proposal.operation.end }, beforeDuration: observed.sequenceDuration, expectedAfterDuration: subtractRationalTimes(observed.sequenceDuration, removed), sequenceId: "t", revision: "r1", targetIdentity: "native-clip", expiresAt: "2027-01-01T00:00:00Z" };
    const now = Date.parse("2026-12-01T00:00:00Z");
    assert.deepEqual(checkNativeCutPreview(proposal, observed, preview, now), {
      status: "matched", evidence: "caller-supplied", authorization: "not-authorized",
    });
    const fabricated = { ...observed, targetIdentity: "fabricated-observation" };
    assert.deepEqual(checkNativeCutPreview(proposal, fabricated, { ...preview, targetIdentity: fabricated.targetIdentity }, now), {
      status: "matched", evidence: "caller-supplied", authorization: "not-authorized",
    });
    assert.equal(proposal.authorization, "not-authorized");
    for (const altered of [
      { ...proposal, operationId: "sha256:" + "0".repeat(64) },
      { ...proposal, planDigest: "sha256:" + "1".repeat(64) },
      { ...proposal, decisionIndex: proposal.decisionIndex + 1 },
      { ...proposal, analysisRef: { ...proposal.analysisRef, artifactDigest: "sha256:" + "2".repeat(64) } },
      { ...proposal, source: { ...proposal.source, sourceDigest: "f".repeat(64) } },
      { ...proposal, sourceRange: { ...proposal.sourceRange, start: proposal.sourceRange.start + 0.1 } },
    ]) {
      assert.equal(checkNativeCutPreview(altered, observed, preview, now).status, "unavailable");
    }
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, beforeDuration: { value: "100", timescale: "10" } }, now).status, "matched");
    assert.equal(checkNativeCutPreview(proposal, { ...observed, libraryId: "other" }, preview, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, targetIdentity: undefined }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, revision: "stale" }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, range: { ...preview.range, end: { value: "999", timescale: "1" } } }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, expiresAt: "2026-11-01T00:00:00Z" }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, beforeDuration: { value: "11", timescale: "1" } }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, observed, { ...preview, expectedAfterDuration: { value: "10", timescale: "1" } }, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, { ...observed, sequenceStart: { value: "20", timescale: "1" } }, preview, now).status, "unavailable");
    assert.equal(checkNativeCutPreview(proposal, { ...observed, sequenceDuration: { value: "0", timescale: "1" } }, preview, now).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("planning rejects missing speech evidence at the final brief check", async () => {
  const f = await fixture();
  try {
    let reads = 0;
    let missing = false;
    const store = Object.create(f.briefStore) as typeof f.briefStore;
    store.read = async (projectId) => {
      const result = await f.briefStore.read(projectId);
      if (++reads === 2) missing = true;
      return result;
    };
    const artifacts = {
      put: f.artifacts.put.bind(f.artifacts),
      get: async (digest: string) => missing ? undefined : f.artifacts.get(digest),
    };
    const result = await createEditDecisionPlan(f.request, artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("planning rechecks brief after the final evidence reads", async () => {
  const f = await fixture();
  try {
    let reads = 0;
    let changed = false;
    const store = Object.create(f.briefStore) as typeof f.briefStore;
    store.read = async (projectId) => {
      const result = await f.briefStore.read(projectId);
      reads++;
      return changed ? { ...result, state: "draft" as const } : result;
    };
    const artifacts = {
      put: f.artifacts.put.bind(f.artifacts),
      get: async (digest: string) => {
        if (reads >= 2) changed = true;
        return f.artifacts.get(digest);
      },
    };
    const result = await createEditDecisionPlan(f.request, artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("brief conformance requires a verified artifact bound to the approved target and revision", async () => {
  const { assessBriefArtifact } = await import("../../../packages/runtime/src/planning/brief-conformance.js");
  const f = await fixture();
  try {
    const planned = await createEditDecisionPlan(f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    const finalRevision = { ...f.request.revision, id: "r2", sequence: 2 };
    const execution = { status: "verified" as const, planDigest: planned.plan.planDigest, baseRevision: f.request.revision, finalRevision };
    const artifact = { status: "passed" as const, target: { projectId: "p", sequenceId: "t" }, revision: finalRevision,
      fileDigest: `sha256:${"a".repeat(64)}`, durationSeconds: 6, width: 1080, height: 1920 };
    const result = assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, execution, artifact);
    assert.equal(result.status, "incomplete");
    assert.equal(result.checks.find((check) => check.name === "duration")?.status, "passed");
    assert.equal(result.checks.find((check) => check.name === "aspect-ratio")?.status, "passed");
    assert.equal(result.checks.find((check) => check.name === "duration")?.nextStep, undefined);
    for (const name of ["source-coverage", "music", "captions"] as const) {
      assert.ok(result.checks.find((check) => check.name === name)?.nextStep);
    }
    assert.equal(result.nativeAcceptance, "unavailable");
    assert.equal(result.binding?.artifactDigest, artifact.fileDigest);
    assert.equal(assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, execution, { ...artifact, fileDigest: "a".repeat(64) }).checks[0]?.status, "passed");
    for (const alteredExecution of [
      { ...execution, status: "unavailable" as const },
      { ...execution, planDigest: "other" },
      { ...execution, baseRevision: { ...execution.baseRevision, id: "other" } },
    ]) {
      assert.equal(assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, alteredExecution, artifact).checks[0]?.status, "unavailable");
      assert.ok(assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, alteredExecution, artifact).checks[0]?.nextStep);
    }
    for (const invalidRevision of [null, { ...finalRevision, id: "" }, { ...finalRevision, sequence: -1 }, { ...finalRevision, timestamp: "" }]) {
      const rejected = assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan,
        { ...execution, finalRevision: invalidRevision as any }, { ...artifact, revision: invalidRevision as any });
      assert.equal(rejected.checks.find((check) => check.name === "duration")?.status, "unavailable");
      assert.equal(rejected.binding, undefined);
    }
    const changedSource = structuredClone(planned.plan);
    changedSource.source.mediaId = "other-source";
    const changedDecision = structuredClone(planned.plan);
    changedDecision.decisions[0]!.rationale = "changed after approval";
    for (const changedPlan of [changedSource, changedDecision]) {
      const rejected = assessBriefArtifact(f.request.brief, f.request.accepted, changedPlan, execution, artifact);
      assert.equal(rejected.checks.find((check) => check.name === "duration")?.status, "unavailable");
      assert.equal(rejected.binding, undefined);
    }
    const withoutSourceDigest = structuredClone(planned.plan);
    delete withoutSourceDigest.source.sourceDigest;
    const withoutOccurrence = { ...structuredClone(planned.plan), occurrenceId: "" };
    for (const malformed of [withoutSourceDigest, withoutOccurrence]) {
      const { planDigest: _old, ...content } = malformed;
      const encoded = JSON.stringify(content, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);
      const resigned = { ...content, planDigest: `sha256:${createHash("sha256").update(encoded).digest("hex")}` };
      const rejected = assessBriefArtifact(f.request.brief, f.request.accepted, resigned, { ...execution, planDigest: resigned.planDigest }, artifact);
      assert.equal(rejected.checks.find((check) => check.name === "duration")?.status, "unavailable");
    }
    const malformedPlan = { ...planned.plan, planDigest: "not-a-digest" };
    assert.equal(assessBriefArtifact(f.request.brief, f.request.accepted, malformedPlan,
      { ...execution, planDigest: malformedPlan.planDigest }, artifact).checks[0]?.status, "unavailable");
    const revisedBrief = { ...f.request.brief, theme: "changed" };
    assert.equal(assessBriefArtifact(revisedBrief, f.request.accepted, planned.plan, execution, artifact).checks[0]?.status, "unavailable");
    for (const changed of [
      { ...artifact, target: { ...artifact.target, sequenceId: "wrong" } },
      { ...artifact, revision: { ...artifact.revision, sequence: 999 } },
      { ...artifact, status: "failed" as const },
      { ...artifact, fileDigest: "" },
    ]) {
      const rejected = assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, execution, changed);
      assert.equal(rejected.checks.find((check) => check.name === "duration")?.status, "unavailable");
      assert.equal(rejected.nativeAcceptance, "unavailable");
    }
    const failed = assessBriefArtifact(f.request.brief, f.request.accepted, planned.plan, execution, { ...artifact, durationSeconds: 20, width: 1920, height: 1080 });
    assert.equal(failed.checks.find((check) => check.name === "duration")?.status, "failed");
    assert.equal(failed.checks.find((check) => check.name === "aspect-ratio")?.status, "failed");
    assert.match(failed.checks.find((check) => check.name === "duration")?.nextStep ?? "", /review/i);
    assert.match(failed.checks.find((check) => check.name === "aspect-ratio")?.nextStep ?? "", /review/i);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless execution retains reviewed evidence when caller mutates its request", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const service = new HeadlessDecisionPlanService({ readProject: async () => structuredClone(f.request.snapshot),
      storeForProject: () => f.briefStore, artifacts: f.artifacts, index: f.index,
      verifySource: verifyLocalMediaSource, currentProvider: () => f.request.speechContext.provider });
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext, vadContext: _vadContext, ...input } = structuredClone(f.request);
    const planned = await service.plan(input);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    const result = await service.executeAcceptedPlan(input, planned.plan.planDigest, async () => {
      delete (input as { speechRef?: unknown }).speechRef;
      delete (input as { vadRef?: unknown }).vadRef;
      await f.index.save({ ...f.record, speech: { ...f.record.speech, words: [] } });
      return { undoId: "undo-fixture" };
    }, async () => {});
    assert.equal(result.status, "applied-unverified");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless planning snapshots request before project reads", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext, vadContext: _vadContext, ...input } = structuredClone(f.request);
    const common = { storeForProject: () => f.briefStore, artifacts: f.artifacts, index: f.index,
      verifySource: verifyLocalMediaSource, currentProvider: () => f.request.speechContext.provider };
    const expected = await new HeadlessDecisionPlanService({ ...common, readProject: async () => structuredClone(f.request.snapshot) }).plan(input);
    const observed = await new HeadlessDecisionPlanService({ ...common, readProject: async () => {
      input.caption.maxWordsPerGroup = 1;
      return structuredClone(f.request.snapshot);
    } }).plan(input);
    assert.deepEqual(observed, expected);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless evidence recheck rejects provider drift during final index read", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext, vadContext: _vadContext, ...input } = structuredClone(f.request);
    const provider = f.request.speechContext.provider;
    const common = { readProject: async () => structuredClone(f.request.snapshot), storeForProject: () => f.briefStore,
      artifacts: f.artifacts, verifySource: verifyLocalMediaSource };
    const planned = await new HeadlessDecisionPlanService({ ...common, index: f.index, currentProvider: () => provider }).plan(input);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    let changed = false;
    let reads = 0;
    const index = Object.create(f.index) as typeof f.index;
    index.load = async (source) => {
      const result = await f.index.load(source);
      if (++reads === 4) changed = true;
      return result;
    };
    const service = new HeadlessDecisionPlanService({ ...common, index,
      currentProvider: (kind) => kind === "speech" && changed ? { ...provider, version: "changed" } : provider });
    await assert.rejects(service.recheckEvidence(input, planned.plan), /ANALYSIS_STALE_PROVIDER/);
    changed = false;
    const executing = new HeadlessDecisionPlanService({ ...common, index: f.index,
      currentProvider: (kind) => kind === "speech" && changed ? { ...provider, version: "changed" } : provider });
    let verifies = 0;
    const outcome = await executing.executeAcceptedPlan(input, planned.plan.planDigest, async () => ({ undoId: "undo-provider" }), async () => {
      if (++verifies === 2) changed = true;
    });
    assert.equal(outcome.status, "applied-unverified");
    assert.equal(outcome.edit.undoId, "undo-provider");
    let artifactReads = 0;
    const racingArtifacts = { put: f.artifacts.put.bind(f.artifacts), get: async (digest: string) => {
      const bytes = await f.artifacts.get(digest);
      if (++artifactReads === 4) await f.index.save({ ...f.record, speech: { ...f.record.speech, words: [] } });
      return bytes;
    } };
    const racingIndex = new HeadlessDecisionPlanService({ ...common, artifacts: racingArtifacts, index: f.index, currentProvider: () => provider });
    await assert.rejects(racingIndex.recheckEvidence(input, planned.plan), /ANALYSIS_STALE/);
    await f.index.save(f.record);
    let armed = false;
    artifactReads = 0;
    const postCommitArtifacts = { put: f.artifacts.put.bind(f.artifacts), get: async (digest: string) => {
      const bytes = await f.artifacts.get(digest);
      if (armed && ++artifactReads === 4) await f.index.save({ ...f.record, speech: { ...f.record.speech, words: [] } });
      return bytes;
    } };
    const postCommit = new HeadlessDecisionPlanService({ ...common, artifacts: postCommitArtifacts, index: f.index, currentProvider: () => provider });
    const changedIndex = await postCommit.executeAcceptedPlan(input, planned.plan.planDigest, async () => {
      armed = true;
      return { undoId: "undo-index" };
    }, async () => {});
    assert.equal(changedIndex.status, "applied-unverified");
    assert.equal(changedIndex.edit.undoId, "undo-index");
    await f.index.save(f.record);
    let assetChanged = false;
    const asyncProvider = new HeadlessDecisionPlanService({ ...common, index: f.index, currentProvider: (async () => {
      await Promise.resolve();
      if (assetChanged) throw new Error("ANALYSIS_STALE_PROVIDER: model asset changed");
      return provider;
    }) });
    const asyncPlan = await asyncProvider.plan(input);
    assert.equal(asyncPlan.status, "available", asyncPlan.status === "unavailable" ? asyncPlan.reason : undefined);
    if (asyncPlan.status !== "available") return;
    const changedAsset = await asyncProvider.executeAcceptedPlan(input, asyncPlan.plan.planDigest, async () => {
      assetChanged = true;
      return { undoId: "undo-asset" };
    }, async () => {});
    assert.equal(changedAsset.status, "applied-unverified");
    assert.equal(changedAsset.edit.undoId, "undo-asset");
    assert.equal((await asyncProvider.plan(input)).status, "unavailable");
    let snapshot = structuredClone(f.request.snapshot);
    let projectReads = 0; let lateProviderCalls = 0;
    const projectRace = new HeadlessDecisionPlanService({ ...common, index: f.index,
      readProject: async () => { projectReads++; return structuredClone(snapshot); },
      currentProvider: async () => {
        if (projectReads >= 2 && ++lateProviderCalls === 5) snapshot.revision.sequence++;
        return provider;
      } });
    const changedProject = await projectRace.plan(input);
    assert.equal(changedProject.status, "unavailable");
    if (changedProject.status === "unavailable") assert.match(changedProject.reason, /STALE_CONTEXT/);
    let providerDrift = false; projectReads = 0;
    const lateBriefStore = Object.create(f.briefStore) as typeof f.briefStore;
    lateBriefStore.read = async (projectId) => {
      const record = await f.briefStore.read(projectId);
      if (projectReads >= 3) providerDrift = true;
      return record;
    };
    const providerRace = new HeadlessDecisionPlanService({ ...common, index: f.index,
      storeForProject: () => lateBriefStore,
      readProject: async () => { projectReads++; return structuredClone(f.request.snapshot); },
      currentProvider: async () => providerDrift ? { ...provider, version: "changed at final brief read" } : provider });
    const changedProviderAtFinalBrief = await providerRace.plan(input);
    assert.equal(changedProviderAtFinalBrief.status, "unavailable");
    if (changedProviderAtFinalBrief.status === "unavailable") assert.match(changedProviderAtFinalBrief.reason, /ANALYSIS_STALE_PROVIDER/);
    projectReads = 0; lateProviderCalls = 0;
    const briefRace = new HeadlessDecisionPlanService({ ...common, index: f.index,
      readProject: async () => { projectReads++; return structuredClone(f.request.snapshot); },
      currentProvider: async () => {
        if (projectReads >= 2 && ++lateProviderCalls === 5) await f.briefStore.revise("p", f.draft.digest, { ...f.request.brief, theme: "changed during provider verification" });
        return provider;
      } });
    const changedBrief = await briefRace.plan(input);
    assert.equal(changedBrief.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless execution preserves committed Undo data across verifier mutation", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const service = new HeadlessDecisionPlanService({ readProject: async () => structuredClone(f.request.snapshot),
      storeForProject: () => f.briefStore, artifacts: f.artifacts, index: f.index,
      verifySource: verifyLocalMediaSource, currentProvider: () => f.request.speechContext.provider });
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext, vadContext: _vadContext, ...input } = structuredClone(f.request);
    const planned = await service.plan(input);
    assert.equal(planned.status, "available"); if (planned.status !== "available") return;
    const original = { undoId: "original" };
    const result = await service.executeAcceptedPlan(input, planned.plan.planDigest, async () => original, async (edit) => {
      edit.undoId = "altered";
      original.undoId = "altered";
    });
    assert.equal(result.edit.undoId, "original");
    const uncloneable = await service.executeAcceptedPlan(input, planned.plan.planDigest,
      async () => ({ undoId: "recoverable", unsupported: () => {} }), async () => {});
    assert.equal(uncloneable.status, "applied-unverified");
    assert.equal(uncloneable.edit.undoId, "recoverable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("cut planning preserves required source coverage and allows independently retained duplicates", async () => {
  const f = await fixture();
  try {
    const brief = { ...f.request.brief, requiredContent: ["whole source"], sourceCoverage: [{ requirement: "whole source", sourceId: "m", sourceDigest: f.request.speechContext.source.sourceDigest, start: 0, end: 10 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "coverage-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const request = { ...f.request, brief, accepted: acceptCreativeBrief(brief), snapshot: { ...f.request.snapshot, timeline: {
      ...f.request.snapshot.timeline, clips: f.request.snapshot.timeline.clips.map((clip) => ({ ...clip, role: "video" as const })),
    } } };
    const before = structuredClone(request.snapshot);
    const blocked = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(blocked.status, "available");
    if (blocked.status !== "available") return;
    assert.equal(blocked.plan.decisions.some((decision) => decision.kind === "cut"), false);
    assert.ok(blocked.plan.warnings.some((warning) => /required.*coverage/i.test(warning)));
    assert.deepEqual(request.snapshot, before);
    const duplicate = { ...request.snapshot.timeline.clips[0]!, id: "duplicate", start: 10, enabled: true, startTime: { value: "10", timescale: "1" } };
    const snapshot = { ...request.snapshot, timeline: { ...request.snapshot.timeline, duration: 20, durationTime: { value: "20", timescale: "1" }, clips: [...request.snapshot.timeline.clips, duplicate] } };
    const retained = await createEditDecisionPlan({ ...request, snapshot }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(retained.status, "available");
    if (retained.status !== "available") return;
    assert.ok(retained.plan.decisions.some((decision) => decision.kind === "cut"));
    duplicate.enabled = false;
    const disabled = await createEditDecisionPlan({ ...request, snapshot }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(disabled.status, "available");
    if (disabled.status !== "available") return;
    assert.equal(disabled.plan.decisions.some((decision) => decision.kind === "cut"), false);
    duplicate.enabled = true;
    const wrongRole = structuredClone(snapshot);
    (wrongRole.timeline.clips[1] as { role: string }).role = "audio";
    const mismatchedRole = await createEditDecisionPlan({ ...request, snapshot: wrongRole }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(mismatchedRole.status, "available");
    if (mismatchedRole.status !== "available") return;
    assert.equal(mismatchedRole.plan.decisions.some((decision) => decision.kind === "cut"), false);
    duplicate.duration = 3;
    duplicate.durationTime = { value: "3", timescale: "1" };
    const partial = await createEditDecisionPlan({ ...request, snapshot }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(partial.status, "available");
    if (partial.status !== "available") return;
    assert.equal(partial.plan.decisions.some((decision) => decision.kind === "cut"), false);
    const tail = { ...duplicate, id: "duplicate-tail", start: 13, startTime: { value: "13", timescale: "1" },
      sourceStart: 3, sourceStartTime: { value: "3", timescale: "1" }, duration: 7, durationTime: { value: "7", timescale: "1" } };
    const joined = { ...snapshot, timeline: { ...snapshot.timeline, clips: [...snapshot.timeline.clips, tail] } };
    const union = await createEditDecisionPlan({ ...request, snapshot: joined }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(union.status, "available");
    if (union.status !== "available") return;
    assert.ok(union.plan.decisions.some((decision) => decision.kind === "cut"));
    tail.sourceStartTime = { value: "31", timescale: "10" };
    const gap = await createEditDecisionPlan({ ...request, snapshot: joined }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(gap.status, "available");
    if (gap.status !== "available") return;
    assert.equal(gap.plan.decisions.some((decision) => decision.kind === "cut"), false);
    duplicate.duration = 10;
    duplicate.durationTime = { value: "10", timescale: "1" };
    const unknownDuration = structuredClone(snapshot);
    delete (unknownDuration.timeline as { durationTime?: unknown }).durationTime;
    const unknown = await createEditDecisionPlan({ ...request, snapshot: unknownDuration }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(unknown.status, "available");
    if (unknown.status !== "available") return;
    assert.equal(unknown.plan.decisions.some((decision) => decision.kind === "cut"), false);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a cut touching but not crossing a required interval remains available", async () => {
  const f = await fixture();
  try {
    const brief = { ...f.request.brief, requiredContent: ["opening"], sourceCoverage: [{ requirement: "opening", sourceId: "m", sourceDigest: f.request.speechContext.source.sourceDigest, start: 0, end: 2.3 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "boundary-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const result = await createEditDecisionPlan({ ...f.request, brief, accepted: acceptCreativeBrief(brief) }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "available");
    if (result.status === "available") assert.ok(result.plan.decisions.some((decision) => decision.kind === "cut"));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("optional filler observations bind speech and remain unavailable for execution", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, words: [
      { text: "Hello.", start: 1, end: 2, confidence: 0.98 },
      { text: "um,", start: 3, end: 3.3, confidence: 0.99, filler: true },
      { text: "uh,", start: 4, end: 4.3, confidence: 0.55 },
      { text: "Again", start: 5, end: 6, confidence: 0.96 },
    ], protectedSegments: [{ kind: "speech" as const, start: 3.9, end: 4.4 }] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const request = { ...f.request, speechRef, vadRef: undefined, vadContext: undefined };
    const original = structuredClone(request.snapshot);
    const normal = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    const observed = await createEditDecisionPlan({ ...request, includeFillerObservations: true }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(normal.status, "available"); assert.equal(observed.status, "available");
    if (normal.status !== "available" || observed.status !== "available") return;
    assert.equal(normal.plan.decisions.some((item) => item.kind === "filler-observation"), false);
    const fillers = observed.plan.decisions.filter((item) => item.kind === "filler-observation");
    assert.equal(fillers.length, 2);
    assert.ok(fillers.every((item) => item.support === "unavailable" && item.reviewRequired === true));
    assert.deepEqual(fillers.map((item) => item.word.text), ["um,", "uh,"]);
    assert.deepEqual(fillers[0]?.word, { text: "um,", start: 3, end: 3.3, confidence: 0.99 });
    assert.ok(fillers[0]?.reasonCodes.includes("ANALYZER_MARKED_FILLER"));
    assert.ok(fillers.every((item) => item.reasonCodes.includes("VOCABULARY_MATCH")));
    assert.deepEqual(fillers.map((item) => item.confidenceStatus), ["meets-threshold", "below-threshold"]);
    assert.deepEqual(fillers.map((item) => item.protection), ["not-evaluated", "overlaps-protected"]);
    assert.ok(fillers.every((item) => item.analysisRef.artifactDigest === speechRef.artifactDigest));
    assert.ok(observed.plan.warnings.some((warning) => /not.*(safe|remov)/i.test(warning)));
    assert.ok(observed.plan.warnings.some((warning) => /transcription may omit fillers/i.test(warning)));
    assert.notEqual(normal.plan.planDigest, observed.plan.planDigest);
    assert.deepEqual(request.snapshot, original);
    await writeFile(f.path, "changed source");
    assert.notEqual((await createEditDecisionPlan({ ...request, includeFillerObservations: true }, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "available");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("filler observations warn that transcription can omit fillers", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, words: [{ text: "Hello.", start: 1, end: 2, confidence: 0.98 }] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const request = { ...f.request, speechRef, vadRef: undefined, vadContext: undefined };
    const normal = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    const observed = await createEditDecisionPlan({ ...request, includeFillerObservations: true }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(normal.status, "available"); assert.equal(observed.status, "available");
    if (normal.status !== "available" || observed.status !== "available") return;
    assert.equal(observed.plan.decisions.some((item) => item.kind === "filler-observation"), false);
    assert.ok(observed.plan.warnings.some((warning) => /transcription may omit fillers/i.test(warning)));
    assert.equal(normal.plan.warnings.some((warning) => /transcription may omit fillers/i.test(warning)), false);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("filler observations fail closed without complete source-bound speech", async () => {
  const f = await fixture();
  try {
    const invalid = await createEditDecisionPlan({ ...f.request, includeFillerObservations: "yes" } as unknown as typeof f.request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(invalid.status, "unavailable");
    const noSpeech = { ...f.request, includeFillerObservations: true, speechRef: undefined, speechContext: undefined, vadRef: undefined, vadContext: undefined };
    const missing = await createEditDecisionPlan(noSpeech, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(missing.status, "available");
    if (missing.status !== "available") return;
    assert.ok(missing.plan.decisions.some((item) => item.kind === "filler-unavailable"));
    assert.equal(missing.plan.decisions.some((item) => item.kind === "filler-observation"), false);
    const partialContext = { ...f.request.speechContext, range: { start: 0, end: 3 } };
    const partialRef = await pinAnalysisEvidence(f.index, f.artifacts, partialContext, verifyLocalMediaSource);
    const partial = await createEditDecisionPlan({ ...noSpeech, speechRef: partialRef, speechContext: partialContext }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    if (partial.status === "available") {
      assert.ok(partial.plan.decisions.some((item) => item.kind === "filler-unavailable"));
      assert.equal(partial.plan.decisions.some((item) => item.kind === "filler-observation"), false);
    } else {
      assert.match(partial.reason, /coverage|cover/i);
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("filler observations map the selected repeated occurrence without editing it", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, words: [{ text: "um", start: 3, end: 3.3, confidence: 0.95 }] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const snapshot = structuredClone(f.request.snapshot);
    snapshot.timeline.clips[0] = { ...snapshot.timeline.clips[0]!, start: 2, startTime: { value: "2", timescale: "1" },
      sourceStart: 2.5, sourceStartTime: { value: "5", timescale: "2" }, duration: 5, durationTime: { value: "5", timescale: "1" } };
    snapshot.timeline.clips.push({ ...snapshot.timeline.clips[0]!, id: "other", start: 7, startTime: { value: "7", timescale: "1" } });
    const before = structuredClone(snapshot);
    const result = await createEditDecisionPlan({ ...f.request, snapshot, speechRef, vadRef: undefined, vadContext: undefined, includeFillerObservations: true }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const filler = result.plan.decisions.find((item) => item.kind === "filler-observation");
    assert.ok(filler && filler.kind === "filler-observation");
    assert.equal(filler.range.start, 2.5);
    assert.equal(filler.sourceRange.start, 3);
    assert.deepEqual(snapshot, before);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent cut proposals report pinned speech overlap without mutation", async () => {
  const f = await fixture();
  try {
    const before = structuredClone(f.request.snapshot);
    const input = { ...f.request, agentCutProposals: [{ startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, rationale: "Remove a false start.", intent: "semantic" as const }] };
    const result = await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const decision = result.plan.decisions.find((item) => item.kind === "agent-cut");
    assert.ok(decision && decision.kind === "agent-cut");
    assert.equal(decision.reviewRequired, true);
    assert.equal(decision.support, "unavailable");
    assert.equal(decision.boundaryAssessment.kind, "semantic-removal-candidate");
    assert.equal(decision.boundaryAssessment.verification, "unverified");
    assert.equal(decision.boundaryAssessment.start.insideWord, false);
    assert.equal(decision.boundaryAssessment.end.insideWord, false);
    assert.equal(decision.candidate.rationale, "Remove a false start.");
    assert.ok(decision.candidate.evidence.some((e) => /hello/i.test(e)));
    assert.ok(decision.candidate.evidence.some((e) => /VAD.*speech/i.test(e)));
    assert.ok(decision.candidate.evidence.some((e) => /confidence.*unavailable/i.test(e)));
    assert.ok(result.plan.warnings.some((warning) => /word confidence.*(text|timing)/i.test(warning)));
    assert.deepEqual(f.request.snapshot, before);
    const { prepareNativeCutHandoff } = await import("../../../packages/runtime/src/planning/native-plan-handoff.js");
    const native = await prepareNativeCutHandoff(input, result.plan, result.plan.decisions.indexOf(decision),
      { libraryId: "library", eventId: "event", projectId: "p", sequenceId: "t" }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(native.status, "unavailable");
    const changed = await createEditDecisionPlan({ ...input, agentCutProposals: [{ ...input.agentCutProposals[0]!, rationale: "Different editorial rationale." }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(changed.status, "available");
    if (changed.status === "available") assert.notEqual(changed.plan.planDigest, result.plan.planDigest);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent cut proposals require verified speech and VAD evidence", async () => {
  const f = await fixture();
  try {
    const input = { ...f.request, vadRef: undefined, vadContext: undefined, agentCutProposals: [{ startTime: { value: "12", timescale: "10" }, durationTime: { value: "3", timescale: "10" }, rationale: "Remove a false start.", intent: "semantic" as const }] };
    const result = await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "unavailable");
    const speechContext = { ...f.request.speechContext, range: { start: 0, end: 3 } };
    const vadContext = { ...f.request.vadContext, range: { start: 0, end: 3 } };
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, vadContext, verifyLocalMediaSource);
    const partial = await createEditDecisionPlan({ ...input, speechContext, vadContext, speechRef, vadRef }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(partial.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent cuts reject protected speech, stale source and malformed timing", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, protectedSegments: [{ kind: "speech" as const, start: 1.1, end: 1.6 }] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const proposal = { startTime: { value: "12", timescale: "10" }, durationTime: { value: "3", timescale: "10" }, rationale: "Remove a false start.", intent: "semantic" as const };
    const request = { ...f.request, speechRef, vadRef, agentCutProposals: [proposal] };
    const protectedResult = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(protectedResult.status, "unavailable");
    if (protectedResult.status === "unavailable") assert.match(protectedResult.reason, /protected/i);
    const badFrame = await createEditDecisionPlan({ ...request, agentCutProposals: [{ ...proposal, startTime: { value: "121", timescale: "100" } }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(badFrame.status, "unavailable");
    await f.index.save({ ...f.record, speech: { ...f.record.speech, protectedSegments: [{ kind: "speech" as const, start: 1.5, end: 1.6 }] } });
    const touchingSpeechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const touchingVadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const touching = await createEditDecisionPlan({ ...request, speechRef: touchingSpeechRef, vadRef: touchingVadRef }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(touching.status, "unavailable");
    if (touching.status === "unavailable") assert.match(touching.reason, /protected/i);
    await writeFile(f.path, "changed source");
    const stale = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(stale.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent cuts cannot remove required source coverage", async () => {
  const f = await fixture();
  try {
    const brief = { ...f.request.brief, requiredContent: ["opening"], sourceCoverage: [{ requirement: "opening", sourceId: "m", sourceDigest: f.request.speechContext.source.sourceDigest, start: 0, end: 2 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "agent-coverage-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const proposal = { startTime: { value: "12", timescale: "10" }, durationTime: { value: "3", timescale: "10" }, rationale: "Remove a false start.", intent: "semantic" as const };
    const result = await createEditDecisionPlan({ ...f.request, brief, accepted: acceptCreativeBrief(brief), agentCutProposals: [proposal] }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "unavailable");
    if (result.status === "unavailable") assert.match(result.reason, /required source coverage/i);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("filler observations and custom pause margins coexist in a single reviewed plan", async () => {
  const f = await fixture();
  try {
    const speech = { ...f.record.speech, words: [
      { text: "Hello.", start: 1, end: 2, confidence: 0.98 },
      { text: "um,", start: 3, end: 3.3, confidence: 0.99 },
      { text: "Again", start: 4, end: 5, confidence: 0.96 },
    ], vadSegments: [
      { kind: "speech" as const, start: 1, end: 2 },
      { kind: "speech" as const, start: 3, end: 3.3 },
      { kind: "speech" as const, start: 4, end: 5 },
    ] };
    await f.index.save({ ...f.record, speech });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const base = { ...f.request, speechRef, vadRef, includeFillerObservations: true };
    const normal = await createEditDecisionPlan(base, f.artifacts, verifyLocalMediaSource, f.briefStore);
    const shorter = await createEditDecisionPlan({ ...base, pauseMarginSeconds: 0.1 }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(normal.status, "available"); assert.equal(shorter.status, "available");
    if (normal.status !== "available" || shorter.status !== "available") return;
    assert.ok(shorter.plan.decisions.some((item) => item.kind === "filler-observation" && item.word.text === "um,"));
    assert.ok(shorter.plan.decisions.some((item) => item.kind === "cut"));
    assert.ok(shorter.plan.warnings.some((warning) => /margin|listen/i.test(warning)));
    assert.notEqual(normal.plan.planDigest, shorter.plan.planDigest);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("invalid pause margins fail closed even without VAD evidence", async () => {
  const f = await fixture();
  try {
    for (const pauseMarginSeconds of [0.05, 0.21, Number.NaN]) {
      const result = await createEditDecisionPlan({ ...f.request, vadRef: undefined, vadContext: undefined, pauseMarginSeconds }, f.artifacts, verifyLocalMediaSource, f.briefStore);
      assert.equal(result.status, "unavailable");
      if (result.status === "unavailable") assert.match(result.reason, /pause margin/i);
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("unrepresentable short words leave independent decisions reviewable", async () => {
  const f = await fixture();
  try {
    const words = [
      { text: "Third", start: 0.21, end: 0.22, confidence: 0.9 },
      { text: "Fourth", start: 0.23, end: 0.24, confidence: 0.9 },
      ...f.record.speech.words,
    ];
    await f.index.save({ ...f.record, speech: { ...f.record.speech, words } });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const request = { ...f.request, speechRef, vadRef, caption: { ...f.request.caption, maxWordsPerGroup: 1 } };
    const before = structuredClone(request.snapshot);
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available", JSON.stringify(result));
    if (result.status !== "available") return;
    const unavailable = result.plan.decisions.find((decision) => decision.kind === "caption-unavailable");
    assert.match(unavailable?.rationale ?? "", /Third|Fourth/);
    assert.ok(result.plan.decisions.some((decision) => decision.kind === "cut"));
    assert.ok(result.plan.decisions.some((decision) => decision.kind === "music-omission"));
    assert.equal(result.plan.decisions.some((decision) => decision.kind === "caption"), false);
    assert.deepEqual(request.snapshot, before);
    assert.deepEqual(await assertEditDecisionPlanCurrent(request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore), { status: "current" });
    const unsupported = await createEditDecisionPlan({ ...request, caption: { ...request.caption, style: "animated" } }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(unsupported.status, "unavailable");
    await writeFile(f.path, "replaced source");
    assert.equal((await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent proposals reject cuts through recognized retained words", async () => {
  const f=await fixture();
  try {
    const before=structuredClone(f.request.snapshot);
    const result=await createEditDecisionPlan({...f.request,agentCutProposals:[{startTime:{value:"12",timescale:"10"},durationTime:{value:"3",timescale:"10"},rationale:"Remove false start.",intent:"semantic" as const}]},f.artifacts,verifyLocalMediaSource,f.briefStore);
    assert.equal(result.status,"unavailable");
    if(result.status==="unavailable") assert.match(result.reason,/PARTIAL_WORD/);
    assert.deepEqual(f.request.snapshot,before);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("agent boundary assessment distinguishes partial words, fillers, semantic speech and uncertain silence", async () => {
  const { assessAgentCutBoundaries } = await import("../../../packages/runtime/src/planning/agent-cut-boundaries.js");
  const at=(value:number)=>({value:String(Math.round(value*1000)),timescale:"1000"});
  const word=(text:string,start:number,end:number)=>({word:{text,start,end,confidence:0.99},sourceRange:{start,end},sequenceRange:{start,end,startTime:at(start),durationTime:at(end-start)},frameAlignedRange:{start,end}});
  const segment=(start:number,end:number)=>({segment:{kind:"speech" as const,start,end},sourceRange:{start,end},sequenceRange:{start,end,startTime:at(start),durationTime:at(end-start)},frameAlignedRange:{start,end}});
  const range=(start:number,end:number)=>({startTime:at(start),durationTime:at(end-start)});
  const original=[word("either",20.16,20.4),word("open",20.4,20.9),word("open",20.9,22)];
  const failed=assessAgentCutBoundaries({startTime:{value:"610",timescale:"30"},durationTime:{value:"6",timescale:"30"}},original,[segment(19.106,21.118)]);
  assert.equal(failed.kind,"partial-word"); assert.equal(failed.start.insideWord,true); assert.equal(failed.end.insideWord,true);
  const filler=assessAgentCutBoundaries(range(2,2.5),[word("um,",2,2.5)],[segment(2,2.5)]);
  assert.equal(filler.kind,"complete-filler-candidate");assert.equal(filler.verification,"unverified");
  assert.equal(assessAgentCutBoundaries(range(2,2.5),[word("hello",2,2.5)],[segment(2,2.5)]).kind,"semantic-removal-candidate");
  assert.equal(assessAgentCutBoundaries(range(2,2.5),[],[segment(2,2.5)]).kind,"untranscribed-speech-uncertain");
  assert.equal(assessAgentCutBoundaries(range(2,2.5),[],[]).kind,"silence-candidate-uncertain");
  const gap=assessAgentCutBoundaries(range(22.2,22.4),original,[]);
  assert.equal(gap.start.precedingWord?.text,"open");
  assert.deepEqual(gap.start.precedingWord?.startTime,at(20.9));
  assert.equal(gap.verification,"unverified");
});

test("agent filler and silence intents cannot delete recognized semantic speech", async () => {
  const f=await fixture();
  try {
    for(const intent of ["silence","filler"] as const) {
      const proposal={startTime:{value:"1",timescale:"1"},durationTime:{value:"1",timescale:"1"},rationale:"Remove a pause or filler.",intent};
      const result=await createEditDecisionPlan({...f.request,agentCutProposals:[proposal]},f.artifacts,verifyLocalMediaSource,f.briefStore);
      assert.equal(result.status,"unavailable");
      if(result.status==="unavailable") assert.match(result.reason,/INTENT_CONFLICT/);
    }
  } finally {await rm(f.dir,{recursive:true,force:true});}
});

test("filler and apparent-silence intents remain unverified and retain exact ranges", async () => {
  const f=await fixture();
  try {
    const speech={...f.record.speech,words:[f.record.speech.words[0]!,{text:"um",start:3,end:3.3,confidence:0.96},f.record.speech.words[1]!],
      vadSegments:[f.record.speech.vadSegments[0]!,{kind:"speech" as const,start:3,end:3.3},f.record.speech.vadSegments[1]!]};
    await f.index.save({...f.record,speech});
    const speechRef=await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef=await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    const common={...f.request,speechRef,vadRef};
    for(const [intent,start,duration,kind] of [["filler","30","3","complete-filler-candidate"],["silence","24","4","silence-candidate-uncertain"]] as const) {
      const proposal={intent,rationale:"Review this proposed cut.",startTime:{value:start,timescale:"10"},durationTime:{value:duration,timescale:"10"}};
      const result=await createEditDecisionPlan({...common,agentCutProposals:[proposal]},f.artifacts,verifyLocalMediaSource,f.briefStore);
      assert.equal(result.status,"available"); if(result.status!=="available") continue;
      const cut=result.plan.decisions.find(d=>d.kind==="agent-cut");assert.ok(cut && cut.kind==="agent-cut");
      assert.equal(cut.boundaryAssessment.kind,kind);assert.equal(cut.boundaryAssessment.verification,"unverified");
      assert.deepEqual(cut.candidate.sequenceRange.startTime,proposal.startTime);assert.deepEqual(cut.candidate.sequenceRange.durationTime,proposal.durationTime);
    }
    const missing={startTime:{value:"1",timescale:"1"},durationTime:{value:"1",timescale:"1"},rationale:"No intent"};
    const invalid=await createEditDecisionPlan({...common,agentCutProposals:[missing as any]},f.artifacts,verifyLocalMediaSource,f.briefStore);
    assert.equal(invalid.status,"unavailable");
  } finally {await rm(f.dir,{recursive:true,force:true});}

});

test("agent cut proposals accept occurrence edges while preserving evidence gates", async () => {
  const f = await fixture();
  try {
    for (const start of [0, 9]) {
      const proposal = { startTime: { value: String(start), timescale: "1" }, durationTime: { value: "1", timescale: "1" }, rationale: "Review this boundary trim.", intent: "semantic" as const };
      const result = await createEditDecisionPlan({ ...f.request, agentCutProposals: [proposal] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
      assert.equal(result.status, "available");
      if (result.status === "available") assert.ok(result.plan.decisions.some((d) => d.kind === "agent-cut"));
    }
    const clippedEdge = await createEditDecisionPlan({ ...f.request, agentCutProposals: [{ startTime: { value: "0", timescale: "1" }, durationTime: { value: "12", timescale: "10" }, rationale: "Trim the opening.", intent: "semantic" as const }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(clippedEdge.status, "unavailable");
    if (clippedEdge.status === "unavailable") assert.match(clippedEdge.reason, /AGENT_CUT_PARTIAL_WORD/);
    const full = await createEditDecisionPlan({ ...f.request, agentCutProposals: [{ startTime: { value: "0", timescale: "1" }, durationTime: { value: "10", timescale: "1" }, rationale: "Entire clip", intent: "semantic" as const }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(full.status, "unavailable");
    const missing = await createEditDecisionPlan({ ...f.request, vadRef: undefined, vadContext: undefined, agentCutProposals: [{ startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" }, rationale: "Boundary", intent: "semantic" as const }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(missing.status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("agent edge cuts cannot remove required source coverage", async () => {
  const f = await fixture();
  try {
    const brief = { ...f.request.brief, requiredContent: ["opening"], sourceCoverage: [{ requirement: "opening", sourceId: "m", sourceDigest: f.request.speechContext.source.sourceDigest, start: 0, end: 1 }] };
    const store = new JsonCreativeBriefStore(join(f.dir, "edge-coverage-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const result = await createEditDecisionPlan({ ...f.request, brief, accepted: acceptCreativeBrief(brief), agentCutProposals: [{ startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, rationale: "Remove beginning", intent: "semantic" as const }] }, f.artifacts, verifyLocalMediaSource, store);
    assert.equal(result.status, "unavailable");
    if (result.status === "unavailable") assert.match(result.reason, /required source coverage/i);
    await f.index.save({ ...f.record, speech: { ...f.record.speech, protectedSegments: [{ kind: "speech" as const, start: 0, end: 0.5 }] } });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const protectedResult = await createEditDecisionPlan({ ...f.request, speechRef, vadRef, agentCutProposals: [{ startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "2" }, rationale: "Remove beginning", intent: "semantic" as const }] }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(protectedResult.status, "unavailable");
    if (protectedResult.status === "unavailable") assert.match(protectedResult.reason, /protected/i);

  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("integrated caption omissions are visible and bind review to the pinned word", async () => {
  const f = await fixture();
  try {
    const request = { ...f.request, caption: { ...f.request.caption, omitWordIndices: [0] } };
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available", JSON.stringify(result));
    if (result.status !== "available") return;
    const omission = result.plan.decisions.find((decision) => decision.kind === "caption-word-omission");
    assert.ok(omission);
    if (omission.kind !== "caption-word-omission") return;
    assert.equal(omission.word.wordIndex, 0); assert.equal(omission.word.text, "Hello.");
    assert.equal(omission.analysisRef.artifactDigest, f.request.speechRef.artifactDigest);
    assert.ok(result.plan.decisions.filter((decision) => decision.kind === "caption").every((decision) => decision.group.words.every((word) => word.wordIndex !== 0)));
    assert.deepEqual(await assertEditDecisionPlanCurrent(request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore), { status: "current" });
    assert.equal((await assertEditDecisionPlanCurrent(f.request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
    const altered = structuredClone(result.plan);
    const alteredOmission = altered.decisions.find((decision) => decision.kind === "caption-word-omission");
    if (alteredOmission?.kind !== "caption-word-omission") throw new Error("missing omission");
    alteredOmission.word.text = "changed";
    assert.equal((await assertEditDecisionPlanCurrent(request, altered, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "stale");
    const noSpeech = { ...request, speechRef: undefined, speechContext: undefined };
    assert.equal((await createEditDecisionPlan(noSpeech, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("unrepresentable captions still expose reviewed omissions", async () => {
  const f = await fixture();
  try {
    const words = [{ text: "Third", start: 0.21, end: 0.22, confidence: 0.9 }, { text: "Fourth", start: 0.23, end: 0.24, confidence: 0.9 }, ...f.record.speech.words];
    await f.index.save({ ...f.record, speech: { ...f.record.speech, words } });
    const speechRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.speechContext, verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const request = { ...f.request, speechRef, vadRef, caption: { ...f.request.caption, maxWordsPerGroup: 1, omitWordIndices: [3] } };
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available", JSON.stringify(result));
    if (result.status !== "available") return;
    assert.ok(result.plan.decisions.some((decision) => decision.kind === "caption-unavailable"));
    const omission = result.plan.decisions.find((decision) => decision.kind === "caption-word-omission");
    assert.ok(omission); if (omission.kind !== "caption-word-omission") return;
    assert.equal(omission.word.text, "Again"); assert.equal(omission.word.wordIndex, 3);
    assert.equal(omission.analysisRef.artifactDigest, speechRef.artifactDigest);
    assert.deepEqual(await assertEditDecisionPlanCurrent(request, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore), { status: "current" });
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("empty timeline returns actionable EMPTY_TIMELINE guidance without mutation and preserves fail-closed checks", async () => {
  const f = await fixture();
  try {
    const emptySnapshot = { ...structuredClone(f.request.snapshot), timeline: { ...structuredClone(f.request.snapshot.timeline), duration: 0, clips: [] } };
    const before = structuredClone(emptySnapshot);
    const emptyRequest = { ...f.request, snapshot: emptySnapshot };

    const result = await createEditDecisionPlan(emptyRequest, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "unavailable");
    if (result.status !== "unavailable") return;
    assert.equal(result.code, "EMPTY_TIMELINE");
    assert.match(result.reason, /EMPTY_TIMELINE/);
    assert.match(result.reason, /empty/i);
    assert.ok(result.nextStep && /place/i.test(result.nextStep), JSON.stringify(result));
    assert.deepEqual(emptyRequest.snapshot, before);

    // Without registered media, guidance also prompts registering media first.
    const noMediaSnapshot = { ...structuredClone(emptySnapshot), media: [] };
    const noMediaRequest = { ...emptyRequest, snapshot: noMediaSnapshot, speechRef: undefined, speechContext: undefined, vadRef: undefined, vadContext: undefined };
    const noMediaResult = await createEditDecisionPlan(noMediaRequest, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(noMediaResult.status, "unavailable");
    if (noMediaResult.status === "unavailable") {
      assert.equal(noMediaResult.code, "EMPTY_TIMELINE");
      assert.match(noMediaResult.nextStep ?? "", /register/i);
    }

    // Fail-closed: stale revision must not be masked by EMPTY_TIMELINE.
    const staleRevision = await createEditDecisionPlan(
      { ...emptyRequest, revision: { ...f.request.revision, sequence: 99 } },
      f.artifacts,
      verifyLocalMediaSource,
      f.briefStore,
    );
    assert.equal(staleRevision.status, "unavailable");
    if (staleRevision.status === "unavailable") assert.equal(staleRevision.code, undefined);

    // Fail-closed: missing/tampered pinned evidence must not be masked by EMPTY_TIMELINE.
    const missingArtifact = await createEditDecisionPlan(emptyRequest, new InMemoryAnalysisArtifactStore(), verifyLocalMediaSource, f.briefStore);
    assert.equal(missingArtifact.status, "unavailable");
    if (missingArtifact.status === "unavailable") {
      assert.equal(missingArtifact.code, undefined);
      assert.match(missingArtifact.reason, /evidence/i);
    }

    // Fail-closed: mismatched speech and VAD artifacts must not be masked by EMPTY_TIMELINE.
    const changedRecord = { ...f.record, speech: { ...f.record.speech, words: [{ ...f.record.speech.words[0]!, text: "Changed." }, f.record.speech.words[1]!] } };
    await f.index.save(changedRecord);
    const mismatchedVad = await pinAnalysisEvidence(f.index, f.artifacts, f.request.vadContext, verifyLocalMediaSource);
    const mismatched = await createEditDecisionPlan({ ...emptyRequest, vadRef: mismatchedVad }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(mismatched.status, "unavailable");
    if (mismatched.status === "unavailable") assert.equal(mismatched.code, undefined);
    await f.index.save(f.record);

    // Fail-closed: unregistered evidence source must not be masked by EMPTY_TIMELINE.
    const unregisteredSource = await createEditDecisionPlan({ ...emptyRequest, snapshot: noMediaSnapshot }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(unregisteredSource.status, "unavailable");
    if (unregisteredSource.status === "unavailable") assert.equal(unregisteredSource.code, undefined);

    // Non-empty timeline with an unknown occurrenceId must not report EMPTY_TIMELINE.
    const unknownClip = await createEditDecisionPlan({ ...f.request, occurrenceId: "missing-clip" }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(unknownClip.status, "unavailable");
    if (unknownClip.status === "unavailable") {
      assert.equal(unknownClip.code, undefined);
      assert.match(unknownClip.reason, /Exact unique occurrence/);
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("headless decision service and MCP tool description surface empty-timeline next step and fail closed on drift", async () => {
  const f = await fixture();
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const { AgentVideoRuntime } = await import("../../../packages/runtime/src/index.js");
    const { InMemoryEditorAdapter } = await import("../../../packages/testkit/src/index.js");
    const { createMcpServer } = await import("../../../apps/mcp-server/src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

    let snapshot = { ...structuredClone(f.request.snapshot), timeline: { ...structuredClone(f.request.snapshot.timeline), duration: 0, clips: [] } };
    const service = new HeadlessDecisionPlanService({
      readProject: async () => structuredClone(snapshot),
      storeForProject: () => f.briefStore,
      artifacts: f.artifacts,
      index: f.index,
      currentProvider: () => f.request.speechContext.provider,
      verifySource: verifyLocalMediaSource,
    });
    const { snapshot: _snapshot, brief: _brief, accepted: _accepted, speechContext: _speechContext, vadContext: _vadContext, ...input } = f.request;

    const server = createMcpServer(new AgentVideoRuntime(new InMemoryEditorAdapter({ projectId: "fixture", projectName: "Fixture", timelineId: "t", timelineName: "Main", clips: [] })), { headlessDecisionPlans: service });
    const client = new Client({ name: "decision-empty-test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st);
      await client.connect(ct);
      const listed = await client.listTools();
      const decisionTool = listed.tools.find((tool) => tool.name === "headless.decision.plan");
      assert.ok(decisionTool?.description, "expected headless.decision.plan description");
      assert.match(decisionTool.description, /placed.*occurrence|existing.*occurrence/i);
      assert.match(decisionTool.description, /headless\.edit\.approved-preview/);
      assert.match(decisionTool.description, /headless\.edit\.approved-execute/);

      const response = await client.callTool({ name: "headless.decision.plan", arguments: input });
      assert.notEqual(response.isError, true);
      const payload = JSON.parse((response.content as Array<{ text: string }>)[0]!.text);
      assert.equal(payload.status, "unavailable");
      assert.equal(payload.code, "EMPTY_TIMELINE");
      assert.match(payload.reason, /EMPTY_TIMELINE/);
      assert.match(payload.reason, /headless\.rough-cut/);
      assert.match(payload.nextStep, /headless\.edit\.approved-preview/);
      assert.match(payload.nextStep, /headless\.edit\.approved-execute/);
    } finally {
      await client.close();
      await server.close();
    }

    // Without registered media, MCP service guidance also names headless.media.register.
    const noMediaService = new HeadlessDecisionPlanService({
      readProject: async () => structuredClone({ ...snapshot, media: [] }),
      storeForProject: () => f.briefStore,
      artifacts: f.artifacts,
      index: f.index,
      currentProvider: () => f.request.speechContext.provider,
      verifySource: verifyLocalMediaSource,
    });
    const noMediaPlan = await noMediaService.plan({ ...input, speechRef: undefined, vadRef: undefined });
    assert.equal(noMediaPlan.status, "unavailable");
    if (noMediaPlan.status === "unavailable") {
      assert.equal(noMediaPlan.code, "EMPTY_TIMELINE");
      assert.match(noMediaPlan.nextStep ?? "", /headless\.media\.register/);
      assert.match(noMediaPlan.nextStep ?? "", /headless\.edit\.approved-preview/);
      assert.match(noMediaPlan.nextStep ?? "", /headless\.edit\.approved-execute/);
    }

    // Drift during empty-timeline check must still fail closed as STALE_CONTEXT.
    const racing = new HeadlessDecisionPlanService({
      readProject: async () => {
        const observed = structuredClone(snapshot);
        snapshot = { ...snapshot, revision: { ...snapshot.revision, sequence: 2 } };
        return observed;
      },
      storeForProject: () => f.briefStore,
      artifacts: f.artifacts,
      index: f.index,
      currentProvider: () => f.request.speechContext.provider,
      verifySource: verifyLocalMediaSource,
    });
    const stale = await racing.plan(input);
    assert.equal(stale.status, "unavailable");
    if (stale.status === "unavailable") {
      assert.equal(stale.code, undefined);
      assert.match(stale.reason, /STALE_CONTEXT/);
    }
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("measured music is pinned to VAD, reviewed gain and current source levels", async () => {
  const f = await fixture();
  try {
    const music = { mediaId: "music", source: "music.wav", sourceDigest: "sha256:music", mediaKind: "audio" as const, duration: 10 };
    const brief = { ...f.request.brief, musicPolicy: { kind: "specified" as const, value: "background" } };
    const store = new JsonCreativeBriefStore(join(f.dir, "music-brief.json"));
    const draft = await store.create("p", brief); await store.accept("p", draft.digest);
    const input = { ...f.request, brief, accepted: acceptCreativeBrief(brief), snapshot: { ...f.request.snapshot, media: [...f.request.snapshot.media, music] },
      music: { ...f.request.music, music, measuredGain: {}, capabilities: { ...f.request.music.capabilities, staticMusicPreview: true } } };
    const read = async () => ({ rms: 0.1, peak: 0.2, channels: 1 as const });
    const result = await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, store, read);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    const proposal = result.plan.decisions.find((decision) => decision.kind === "music-proposal")!.musicPlan;
    assert.equal(proposal.placement?.gainDb, -16);
    assert.equal(proposal.gainSelection, "measured");
    assert.equal(proposal.gainRecommendation?.status, "measured");
    assert.equal((await assertEditDecisionPlanCurrent(input, result.plan, f.artifacts, verifyLocalMediaSource, store, read)).status, "current");
    assert.equal((await assertEditDecisionPlanCurrent(input, result.plan, f.artifacts, verifyLocalMediaSource, store,
      async () => ({ rms: 0.05, peak: 0.2, channels: 1 }))).status, "stale");
    const manual = await createEditDecisionPlan({ ...input, music: { ...input.music, gainDb: -24 } }, f.artifacts, verifyLocalMediaSource, store, read);
    assert.equal(manual.status, "available");
    if (manual.status !== "available") return;
    const overridden = manual.plan.decisions.find((decision) => decision.kind === "music-proposal")!.musicPlan;
    assert.equal(overridden.placement?.gainDb, -24);
    assert.equal(overridden.gainSelection, "manual");
    assert.notEqual(result.plan.planDigest, manual.plan.planDigest);
    const missing = await createEditDecisionPlan({ ...input, vadRef: undefined, vadContext: undefined }, f.artifacts, verifyLocalMediaSource, store, read);
    assert.equal(missing.status, "available");
    if (missing.status !== "available") return;
    const withheld = missing.plan.decisions.find((decision) => decision.kind === "music-proposal")!.musicPlan;
    assert.equal(withheld.placement, undefined);
    assert.match(withheld.reason, /VAD/);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("a reviewed insertion requires evidence and protects missing speech from same-plan cuts", async () => {
  const f = await fixture();
  try {
    const start = { value: "25", timescale: "10" };
    const inserted = { text: "extra", sourceStartTime: start, sequenceStartTime: start, reviewed: true as const,
      durationTime: { value: "5", timescale: "10" }, uncertaintySeconds: 0.2 };
    const request = { ...f.request, caption: { ...f.request.caption, insertions: [inserted] } };
    const missing = await createEditDecisionPlan({ ...request, speechRef: undefined, speechContext: undefined }, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(missing.status, "unavailable");
    const result = await createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    assert.equal(result.status, "available");
    if (result.status !== "available") return;
    assert.ok(result.plan.decisions.some((item) => item.kind === "caption" && item.group.insertion?.text === "extra"));
    assert.ok(!result.plan.decisions.some((item) => item.kind === "cut" && item.range.start < 3.2 && item.range.end > 2.3));
    assert.ok(result.plan.decisions.some((item) => item.kind === "cut-unavailable" && /reviewer/i.test(item.rationale)));
    const revised = { ...request, caption: { ...request.caption, insertions: [{ ...inserted, text: "changed" }] } };
    assert.notEqual((await assertEditDecisionPlanCurrent(revised, result.plan, f.artifacts, verifyLocalMediaSource, f.briefStore)).status, "current");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

const quietCutReader = async () => ({ peak:0, rms:0, channels:1 as const });

test("opt-in boundary refinement preserves partial words, binds the policy and never enlarges a deletion", async () => {
  const f = await fixture();
  try {
    const proposal = { startTime: { value: "19", timescale: "10" }, durationTime: { value: "22", timescale: "10" },
      intent: "silence" as const, rationale: "Shorten this pause." };
    const input = { ...f.request, agentCutProposals: [proposal], cutRefinement: { guardFrames: 1, maxAdjustmentFrames: 2 } };
    const before = structuredClone(input);
    const result = await createEditDecisionPlan(input, f.artifacts, verifyLocalMediaSource, f.briefStore, quietCutReader);
    assert.equal(result.status, "available", JSON.stringify(result));
    if (result.status !== "available") return;
    const decision = result.plan.decisions.find(d => d.kind === "agent-cut");
    assert.ok(decision && decision.kind === "agent-cut");
    assert.equal(decision.refinement?.status, "adjusted");
    assert.equal(decision.refinement?.original.start, 1.9);
    assert.equal(decision.refinement?.original.end, 4.1);
    assert.deepEqual(decision.refinement?.affectedWords.map(w => w.text), ["Hello.", "Again"]);
    assert.equal(decision.refinement?.guardFrames, 1);
    assert.equal(decision.refinement?.maxAdjustmentFrames, 2);
    assert.equal(decision.candidate.sequenceRange.start, 2.1);
    assert.equal(decision.candidate.sequenceRange.end, 3.9);
    assert.equal(decision.candidate.sourceRange.start, 2.1);
    assert.equal(decision.candidate.sourceRange.end, 3.9);
    assert.equal(decision.reviewRequired, true);
    assert.deepEqual(input, before);
    const revised = { ...input, cutRefinement: { guardFrames: 2, maxAdjustmentFrames: 3 } };
    assert.equal((await assertEditDecisionPlanCurrent(revised,result.plan,f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader)).status, "stale");
    const exceeded = await createEditDecisionPlan({ ...input, cutRefinement:{ guardFrames: 1, maxAdjustmentFrames: 1 } },
      f.artifacts, verifyLocalMediaSource, f.briefStore, quietCutReader);
    assert.equal(exceeded.status, "available");
    if (exceeded.status !== "available") return;
    assert.equal(exceeded.plan.decisions.some(d => d.kind === "agent-cut"), false);
    const unsafe = exceeded.plan.decisions.find(d => d.kind === "cut-unavailable" && d.refinement);
    assert.ok(unsafe && unsafe.kind === "cut-unavailable");
    assert.equal(unsafe.refinement?.status, "review-required");
    assert.match(unsafe.rationale, /window/i);
    await writeFile(f.path, "source changed");
    assert.equal((await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader)).status, "unavailable");
  } finally { await rm(f.dir, {recursive:true, force:true}); }
});

test("refinement abstains on the original clipped open, uncorroborated words, interior speech and blocked edges", async () => {
  const { refineSpeechCut } = await import("../../../packages/runtime/src/planning/speech-cut-refinement.js");
  const { mapSpeechAnalysisToOccurrence } = await import("../../../packages/runtime/src/speech/mapping.js");
  const f = await fixture();
  try {
    const at = (n: number) => ({ value:String(n),timescale:"30" });
    const range = (a: number,b: number) => ({ start:a/30, end:b/30,startTime:at(a),durationTime:at(b-a) });
    const map = (words: typeof f.record.speech.words, vadSegments: Array<{kind:"speech"|"silence"|"breath"; start:number; end:number}>) =>
      mapSpeechAnalysisToOccurrence({ ...f.record.speech, words, vadSegments,
        requestedRange:{start:0,end:30}, observedRange:{start:0,end:30} }, {
        occurrenceId:"clip", mediaId:"m", revision:f.request.revision, sourceRange:range(0,900), sequenceRange:range(0,900),
      },{ sequenceFrameDuration:at(1) });
    const policy = {guardFrames:1,maxAdjustmentFrames:6};
    const failure = map([{text:"either",start:20.16,end:20.4,confidence:0.99},{text:"open",start:20.4,end:20.9,confidence:0.99},
      {text:"open",start:20.9,end:22,confidence:0.99}], [{kind:"speech",start:19.106,end:21.118}]);
    const clipped = refineSpeechCut(failure,range(610,616),"semantic",policy);
    assert.equal(clipped.status,"review-required");
    assert.equal(clipped.adjusted,undefined);
    assert.deepEqual(clipped.affectedWords.map(w => w.text),["either","open"]);
    for (const extra of [
      [{kind:"silence" as const,start:1,end:2}],
      [{kind:"speech" as const,start:2.8,end:3.1}],
      [{kind:"breath" as const,start:2.7,end:3.2}],
    ]) {
      const evidence = map(f.record.speech.words,[...f.record.speech.vadSegments,...extra].sort((a,b)=>a.start-b.start));
      const review = refineSpeechCut(evidence,range(61,119),"silence",policy);
      assert.equal(review.status,"review-required");
      assert.equal(review.adjusted,undefined);
    }
    const uncorroborated = map(f.record.speech.words,[f.record.speech.vadSegments[1]!]);
    assert.equal(refineSpeechCut(uncorroborated,range(60,120),"silence",policy).status,"review-required");
    const partialVad = map(f.record.speech.words,[{kind:"speech",start:1,end:1.01},f.record.speech.vadSegments[1]!]);
    assert.equal(refineSpeechCut(partialVad,range(60,120),"silence",policy).status,"review-required");
    const mid = {text:"um",start:2.6,end:3,confidence:0.99};
    const withFiller = (start: number,end: number) => map([f.record.speech.words[0]!,mid,f.record.speech.words[1]!],
      [f.record.speech.vadSegments[0]!,{kind:"speech",start,end},f.record.speech.vadSegments[1]!]);
    const whole = refineSpeechCut(withFiller(2.5,3.1),range(59,121),"filler",policy);
    assert.equal(whole.status,"adjusted");
    assert.deepEqual(whole.affectedWords.filter(w => w.disposition === "requested-removal").map(w => w.text),["um"]);
    assert.equal(refineSpeechCut(withFiller(2.01,3.99),range(59,121),"semantic",policy).status,"review-required");
    const breath = map(f.record.speech.words,[f.record.speech.vadSegments[0]!,{kind:"breath",start:2,end:2.1},f.record.speech.vadSegments[1]!]);
    const preserved = refineSpeechCut(breath,range(60,120),"silence",policy);
    assert.equal(preserved.adjusted?.start,64/30);
    assert.equal(preserved.adjusted?.end,119/30);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("refinement uses fractional frames on a trimmed second occurrence and excludes protected or adjacent content", async () => {
  const f = await fixture();
  const at = (frames: number) => ({value:String(1001*frames),timescale:"30000"});
  try {
    const snapshot = structuredClone(f.request.snapshot);
    snapshot.timeline.frameDuration = at(1);
    const clip = snapshot.timeline.clips[0]!;
    snapshot.timeline.clips = [
      { ...clip,id:"first",duration:1.001,durationTime:at(30) },
      { ...clip,start:1.001,startTime:at(30),sourceStart:0.5005,sourceStartTime:at(15),duration:6.006,durationTime:at(180) },
    ];
    const proposal = {startTime:at(73),durationTime:at(64),intent:"silence" as const,rationale:"Preserve both edges."};
    const input = {...f.request,snapshot,agentCutProposals:[proposal],cutRefinement:{guardFrames:2,maxAdjustmentFrames:6}};
    const plan = await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    assert.equal(plan.status,"available",JSON.stringify(plan));
    if (plan.status !== "available") return;
    const cut = plan.plan.decisions.find(d => d.kind === "agent-cut");
    assert.ok(cut && cut.kind === "agent-cut");
    assert.equal(cut.refinement?.occurrenceId,clip.id);
    assert.deepEqual(cut.range.startTime,at(77));
    assert.deepEqual(cut.range.durationTime,at(55));
    assert.ok(Math.abs(cut.candidate.sourceRange.start - 62*1001/30000) < 1e-9);
    const outside = await createEditDecisionPlan({...input,agentCutProposals:[{...proposal,startTime:at(29)}]},
      f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    assert.equal(outside.status,"unavailable");
    await f.index.save({...f.record,speech:{...f.record.speech,protectedSegments:[{kind:"silence",start:2.4,end:2.7}]}});
    const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    const protectedPlan = await createEditDecisionPlan({...input,speechRef,vadRef},f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    assert.equal(protectedPlan.status,"available");
    if (protectedPlan.status !== "available") return;
    assert.ok(protectedPlan.plan.decisions.some(d => d.kind === "cut-unavailable" && /protected/i.test(d.rationale)));
    assert.equal(protectedPlan.plan.decisions.some(d => d.kind === "agent-cut"),false);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("ranked cuts independently check the decoded peak and abstain on quiet speech or a missing decoder", async () => {
  const f = await fixture();
  try {
    const input = { ...f.request, cutRefinement: { guardFrames:4,maxAdjustmentFrames:4 } };
    const result = await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore,async request => {
      assert.equal(request.role,"dialogue");
      assert.equal(request.source.sourceDigest,f.request.speechRef.source.sourceDigest);
      assert.equal(request.start,2.4);
      assert.ok(Math.abs(request.duration-1.2)<1e-9);
      return {peak:0.001,rms:0.0002,channels:1};
    });
    assert.equal(result.status,"available",JSON.stringify(result));
    if (result.status !== "available") return;
    const cut = result.plan.decisions.find(d => d.kind === "cut");
    assert.ok(cut && cut.kind === "cut");
    assert.equal(cut.refinement?.status,"adjusted");
    assert.equal(cut.refinement?.acoustic?.peak,0.001);
    assert.equal(cut.candidate.sequenceRange.start,2.4);
    assert.equal(cut.candidate.sequenceRange.end,3.6);
    for (const read of [undefined, async () => ({peak:0.009, rms:0.003,channels:1 as const})]) {
      const held = await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore,read);
      assert.equal(held.status,"available");
      if (held.status !== "available") return;
      assert.equal(held.plan.decisions.some(d => d.kind === "cut"),false);
      assert.ok(held.plan.decisions.some(d => d.kind === "cut-unavailable" && d.refinement?.status === "review-required"));
      assert.equal((await assertEditDecisionPlanCurrent(input,result.plan,f.artifacts,verifyLocalMediaSource,f.briefStore,read)).status,"stale");
    }
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("pause policy measures exact thresholds and preserves compliant and explicitly protected gaps", async () => {
  const f = await fixture();
  try {
    const pausePolicy = { minimumGapSeconds:2, targetPauseSeconds:0.5 };
    const run = (options: typeof pausePolicy & { protectedRanges?: {start:number;end:number}[] }) =>
      createEditDecisionPlan({...f.request,pausePolicy:options},f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    const accepted = await run(pausePolicy);
    assert.equal(accepted.status,"available",JSON.stringify(accepted));
    if (accepted.status !== "available") return;
    const cut = accepted.plan.decisions.find(item => item.kind === "cut");
    assert.ok(cut && cut.kind === "cut" && cut.pause);
    assert.equal(cut.pause.kind,"sentence-break");
    assert.equal(cut.pause.originalSeconds,2);
    assert.equal(cut.pause.removedSeconds,1.5);
    assert.equal(cut.pause.remainingSeconds,0.5);
    assert.deepEqual([cut.range.start,cut.range.end],[2.2,3.7]);
    assert.equal(cut.refinement?.status,"unchanged");
    const changed = {...f.request,pausePolicy:{...pausePolicy,targetPauseSeconds:0.6}};
    assert.equal((await assertEditDecisionPlanCurrent(changed,accepted.plan,f.artifacts,verifyLocalMediaSource,
      f.briefStore,quietCutReader)).status,"stale");
    for (const policy of [{...pausePolicy,minimumGapSeconds:2.001},
      {...pausePolicy,protectedRanges:[{start:2,end:2.1}]}]) {
      const held = await run(policy);
      assert.equal(held.status,"available");
      if (held.status !== "available") return;
      assert.ok(!held.plan.decisions.some(d => d.kind === "cut"));
    }
    for (const invalid of [{...pausePolicy,targetPauseSeconds:2},{...pausePolicy,minimumGapSeconds:Infinity},
      {...pausePolicy,protectedRanges:[{start:2.4,end:2.4}]}]) assert.equal((await run(invalid)).status,"unavailable");
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("adjacent pauses stay independent, and breaths, non-speech beds and low-energy speech stay for review", async () => {
  const f = await fixture();
  try {
    const words = [...f.record.speech.words,{text:"Again!",start:7,end:8,confidence:0.98}];
    const speech = {...f.record.speech,words,vadSegments:words.map(({start,end}) => ({kind:"speech" as const,start,end}))};
    const run = async (extra: {kind:"breath"|"speech";start:number;end:number}[], includeHesitations=false,
      peak=0, role?: "music") => {
      await f.index.save({...f.record,speech:{...speech,vadSegments:[...speech.vadSegments,...extra].sort((a,b) => a.start-b.start)}});
      const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
      const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
      const snapshot = structuredClone(f.request.snapshot);
      if (role) Object.assign(snapshot.timeline.clips[0]!,{role});
      const request = {...f.request,snapshot,speechRef,vadRef,pausePolicy:{minimumGapSeconds:0.8,targetPauseSeconds:0.4,includeHesitations}};
      const plan = await createEditDecisionPlan(request,f.artifacts,verifyLocalMediaSource,f.briefStore,async () => ({peak,rms:peak/2,channels:1}));
      assert.equal(plan.status,"available",JSON.stringify(plan));

      return plan.plan.decisions.filter(d => d.kind === "cut" || d.kind === "cut-unavailable");
    };
    const both = await run([],true);
    assert.deepEqual(both.filter(d=> d.kind === "cut").map(d => [d.pause?.kind,d.range.start,d.range.end]),
      [["sentence-break",2.2,3.8],["hesitation",5.2,6.8]]);
    const defaults = await run([]);
    assert.equal(defaults.filter(d=>d.kind === "cut").length,1);
    assert.ok(defaults.some(d=>d.kind === "cut-unavailable" && d.pause?.kind === "hesitation"));
    for (const kind of ["breath","speech"] as const) {
      const plan = await run([{kind,start:2.8,end:3.1}],true);
      assert.equal(plan.filter(d=>d.kind === "cut").length,1);
      assert.ok(plan.some(d=>d.kind === "cut-unavailable" && d.pause?.kind === (kind==="breath" ? "breath" : "possible-speech")));
    }
    assert.ok(!(await run([],true,0.009)).some(d=>d.kind === "cut"));
    assert.ok(!(await run([],true,0,"music")).some(d=>d.kind === "cut"));
    for (const text of ["I went to...", "Wait…", "“Wait...”", "えっと・・・", "えっと。。。", "Wait . . ."]) {
      words[0] = {...words[0]!,text};
      assert.ok(!(await run([])).some(d=>d.kind === "cut"),text);
      const optedIn = await run([],true);
      assert.deepEqual(optedIn.filter(d=>d.kind === "cut").map(d=>d.pause?.kind),["hesitation","hesitation"]);
    }
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("a compliant gap, changed sources and impossible pause guards cannot authorize another shortening", async () => {
  const f = await fixture();
  try {
    const frame = { value: "1001", timescale: "30000" };
    const snapshot = structuredClone(f.request.snapshot);
    snapshot.timeline.frameDuration = frame;
    const clip = snapshot.timeline.clips[0]!;
    clip.durationTime = {value:"270270",timescale:"30000"};
    clip.duration = 9.009;
    const pausePolicy = { minimumGapSeconds: 1, targetPauseSeconds: 0.6 };
    const request = {...f.request,snapshot,pausePolicy};
    const plan = await createEditDecisionPlan(request,f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    assert.equal(plan.status,"available",JSON.stringify(plan));
    if (plan.status !== "available") return;
    const cut = plan.plan.decisions.find(d=>d.kind === "cut");
    assert.ok(cut && cut.kind === "cut" && cut.pause);
    assert.ok(cut.pause.remainingSeconds >= 0.6 && cut.pause.remainingSeconds < 0.6+1001/30000);
    assert.equal(Number(cut.range.durationTime!.value) % 1001,0);
    const guarded = await createEditDecisionPlan({...request,cutRefinement:{guardFrames:14,maxAdjustmentFrames:10}},
      f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
    assert.equal(guarded.status,"available");
    if (guarded.status === "available") assert.ok(!guarded.plan.decisions.some(d => d.kind === "cut"));
    const shortened = [{start:1,end:2},{start:2.6,end:3.6}];
    const speech = {...f.record.speech,words:f.record.speech.words.map((word,i) => ({...word,...shortened[i]!})),
      vadSegments:shortened.map(range=>({...range,kind:"speech" as const}))};
    await f.index.save({...f.record,speech});
    const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    const compliant = await createEditDecisionPlan({...request,speechRef,vadRef},f.artifacts,verifyLocalMediaSource,
      f.briefStore,async () => { throw new Error("A compliant gap does not need decoding"); });
    assert.equal(compliant.status,"available");
    if (compliant.status === "available") assert.ok(!compliant.plan.decisions.some(d => d.kind === "cut"));
    await writeFile(f.path,"source changed");
    assert.equal((await assertEditDecisionPlanCurrent(request,plan.plan,f.artifacts,verifyLocalMediaSource,
      f.briefStore,quietCutReader)).status,"stale");
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

async function takeFixture(tokens: string[], confidence = 0.98, protectedIndex?: number) {
  const f = await fixture();
  const words = tokens.map((text,i) => tokens.length > 15
    ? { text, start:(i*3+1)/10, end:(i*3+2)/10, confidence }
    : { text, start:(i*6+2)/10, end:(i*6+5)/10, confidence });
  const ranges = words.map(({start,end})=>({start,end,kind:"speech" as const}));
  await f.index.save({...f.record,speech:{...f.record.speech,words,vadSegments:ranges,
    ...(protectedIndex !== undefined ? {protectedSegments:[ranges[protectedIndex]!]} : {})}});
  const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
  const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
  const request = {...f.request,speechRef,vadRef};
  const run = async (selection?: {groupId:string; action:"keep-all"|"reject"|"retain-first"|"retain-second"|"remove-filler"}) => {
    const takeReview = selection ? {selection} : {};
    return createEditDecisionPlan({...request,takeReview},f.artifacts,verifyLocalMediaSource,f.briefStore);
  };
  return {...f,run,request};
}

test("take comparison identifies a restart and requires an explicit, bound retained alternative", async () => {
  const f = await takeFixture(["Today","I","went","to...","I","went","to","Tokyo.","Next."]);
  try {
    const plan = await f.run();
    assert.equal(plan.status,"available",JSON.stringify(plan));
    if (plan.status !== "available") return;
    const group = plan.plan.decisions.find(item=>item.kind === "take-review")?.group;
    assert.ok(group);
    assert.equal(group.kind,"false-start");
    assert.equal(group.first.transcript,"I went to...");
    assert.equal(group.second?.transcript,"I went to Tokyo.");
    assert.equal(group.proposedRetention,"second");
    assert.deepEqual(group.alternatives.map(option=>[option.action,option.retainedTranscript]),
      [["retain-second","Today I went to Tokyo. Next."]]);
    assert.equal(group.occurrenceId,"clip");
    assert.equal(group.sourceDigest,f.request.speechRef.source.sourceDigest);
    assert.equal(group.revision.id,f.request.revision.id);
    assert.equal(group.confidence,0.98);
    assert.equal(plan.plan.decisions.some(d => d.kind === "agent-cut"),false);
    for (const action of ["keep-all","reject"] as const) {
      const kept = await f.run({groupId:group.id,action});
      assert.equal(kept.status,"available");
      if (kept.status !== "available") return;
      assert.ok(!kept.plan.decisions.some(d=>d.kind === "agent-cut"));
      assert.notEqual(kept.plan.planDigest,plan.plan.planDigest);
    }
    const selected = await f.run({groupId:group.id,action:"retain-second"});
    assert.equal(selected.status,"available",JSON.stringify(selected));
    if (selected.status !== "available") return;
    const cut = selected.plan.decisions.find(d => d.kind === "agent-cut");
    assert.ok(cut && cut.kind === "agent-cut");
    assert.equal(cut.takeGroupId,group.id);
    assert.deepEqual([cut.range.start,cut.range.end],[0.8,2.3]);
    assert.deepEqual(cut.refinement?.affectedWords.filter(w=>w.disposition === "requested-removal").map(w=>w.text),["I","went","to..."]);
    assert.equal((await f.run({groupId:"sha256:"+"0".repeat(64),action:"retain-second"})).status,"unavailable");
    assert.equal((await f.run({groupId:group.id,action:"retain-first"})).status,"unavailable");
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("take comparisons preserve quoted speech, emphasis, key facts, low confidence and protected material", async () => {
  for (const [tokens,kind,confidence,protectedIndex] of [
    [["Today","we","released","version","two,","sorry,","version","three.","Next."],"correction"],
    [["では","昨日、","いや、","一昨日の話ですが...","続き。"],"correction"],
    [["Today.","Meet","Monday,","no,","Tuesday.","Next."],"correction"],
    [["He","said","“I","went","to...","I","went","to","Tokyo.”","Then."],"false-start"],
    [["It","is","very,","very","important."],"repetition"],
    [["Start.","We","begin?","Retake.","We","begin.","Next."],"retake"],
    [["Start.","Wait!","Retake.","Wait?","Next."],"retake"],
    [["Start."," ‘Listen","I","went","to...","I","went","to","Tokyo.","Please.’"],"false-start"],
    [["Yes.","um...","Next."],"filler"],
    [["Yes.","えっと…","次です。"],"filler"],
    [["Yes.","go","now…","go","now","home…","Then."],"false-start"],
    [["This","is","um","good."],"filler",0.5],
    [["This","is","um","good."],"filler",0.98,2],
  ] as const) {
    const f = await takeFixture([...tokens],confidence,protectedIndex);
    try {
      const result = await f.run();
      assert.equal(result.status,"available",JSON.stringify(result));
      if (result.status !== "available") return;
      const group = result.plan.decisions.find(d=>d.kind === "take-review" && d.group.kind === kind);
      assert.ok(group && group.kind === "take-review",tokens.join(" "));
      assert.deepEqual(group.group.actions,["keep-all","reject"]);
      assert.equal(group.group.proposedRetention,"all");
      assert.equal((await f.run({groupId:group.group.id,action:kind === "filler" ? "remove-filler" : "retain-second"})).status,"unavailable");
    } finally { await rm(f.dir,{recursive:true,force:true}); }
  }
});

test("a clear second recording permits either whole take, and a Japanese filler stays an observation until selected", async () => {
  for (const [tokens,actions] of [
    [["Start.","We","begin.","Retake.","We","begin.","Next."],["retain-first","retain-second"]],
    [["では、","えっと、","今日は","新しい機能を紹介します。"],["remove-filler"]],
  ] as const) {
    const f = await takeFixture([...tokens]);
    try {
      const result = await f.run();
      assert.equal(result.status,"available");
      if (result.status !== "available") return;
      const review = result.plan.decisions.find(d=>d.kind === "take-review");
      assert.ok(review && review.kind === "take-review");
      const requested = new Set<string>();
      for (const action of actions) {
        assert.ok(review.group.actions.includes(action));
        const alternative: { retainedTranscript: string } | undefined = review.group.alternatives.find(option=>option.action===action);
        assert.ok(alternative);
        assert.equal(alternative.retainedTranscript,action==="remove-filler" ? "では、今日は" : "Start. We begin. Next.");
        const selected = await f.run({groupId:review.group.id,action});
        assert.equal(selected.status,"available",JSON.stringify(selected));
        if (selected.status !== "available") return;
        const cuts = selected.plan.decisions.filter(d=>d.kind === "agent-cut");
        assert.equal(cuts.length,1);
        requested.add(JSON.stringify(cuts[0]!.range));
        assert.ok(cuts[0]!.refinement?.adjusted);
      }
      assert.equal(requested.size,actions.length);
    } finally { await rm(f.dir,{recursive:true,force:true}); }
  }
});

test("take review groups nested filler overlaps and protects a surrounding quotation or one-word emphasis", async () => {
  for (const words of [
    ["Start.","I","um","said...","I","um","said","yes.","Done."],
    ["Start.","“Listen","I","went","to...","I","went","to","Tokyo.","Please.”"],
    ["Listen.","Very...","very","good."],
  ]) {
    const f = await takeFixture(words);
    try {
      const result = await f.run();
      assert.equal(result.status,"available");
      if (result.status !== "available") return;
      const groups = result.plan.decisions.filter(d=> d.kind === "take-review");
      assert.equal(groups.length,1);
      assert.deepEqual(groups[0]!.group.actions,["keep-all","reject"]);
      if (words.includes("um")) assert.equal(groups[0]!.group.overlapping.length,2);
    } finally { await rm(f.dir,{recursive:true,force:true}); }
  }
});

test("take review protects nested quotations without suppressing a later unquoted filler", async () => {
  const protectedCases = [
    ["「『ここ』","えっと","次」"],
    ["“He","said","‘hello’","um","again”"],
    ['"He',"said","'hello'","um",'again"'],
    ['"He',"said",String.raw`\"hello\"`,"um",'again"'],
    ["「『ここ」","えっと","次』"],
    ["“She’s","here","um","again.”"],
    ["‘The","editors’","um","choice.’"],
    ["'The","editors'","um","choice.'"],
    ["'Start.'","'","This","um","line.","'"],
  ];
  const unquotedCases = [
    ["「『ここ』です」","えっと","次"],
    ["“He","said","‘hello’","again.”","um","next."],
    ["It's","the","editors'","um","choice."],
    ["‘It’s","clear.’","um","next."],
  ];
  for (const tokens of [...protectedCases,...unquotedCases]) {
    const f = await takeFixture(tokens);
    try {
      const result = await f.run();
      assert.equal(result.status,"available",JSON.stringify(result));
      if (result.status !== "available") return;
      const group = result.plan.decisions.find(d=>d.kind==="take-review" && d.group.kind==="filler");
      assert.ok(group && group.kind==="take-review",tokens.join(" "));
      const removal = await f.run({groupId:group.group.id,action:"remove-filler"});
      const canRemove = group.group.actions.includes("remove-filler");
      assert.equal(removal.status,canRemove ? "available" : "unavailable");
      if (canRemove && removal.status==="available") assert.equal(removal.plan.decisions.filter(d=>d.kind==="agent-cut").length,1);
      else assert.ok(group.group.reasons.includes("Keep quoted speech."));
      assert.equal(canRemove,unquotedCases.includes(tokens),tokens.join(" "));
    } finally { await rm(f.dir,{recursive:true,force:true}); }
  }
});

test("required brief coverage, new analysis or another occurrence prevents a stale take selection", async () => {
  const f = await takeFixture(["Here.","I","wa-","I","want","tea.","Done."]);
  try {
    const plain = await f.run();
    assert.equal(plain.status,"available");
    if (plain.status !== "available") return;
    const group = plain.plan.decisions.find(d=>d.kind === "take-review")?.group;
    assert.ok(group && group.actions.includes("retain-second"));
    const takeReview = {selection:{groupId:group.id,action:"retain-second" as const}};
    const input = {...f.request,takeReview};
    const selected = await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore);
    assert.equal(selected.status,"available");
    if (selected.status !== "available") return;
    const combined = {...input,agentCutProposals:[{startTime:{value:"8",timescale:"10"},durationTime:{value:"9",timescale:"10"},
      intent:"semantic" as const,rationale:"Repeat the same deletion."}]};
    assert.equal((await createEditDecisionPlan(combined,f.artifacts,verifyLocalMediaSource,f.briefStore)).status,"unavailable");
    assert.equal((await createEditDecisionPlan({...input,pausePolicy:{minimumGapSeconds:1,targetPauseSeconds:0.4}},
      f.artifacts,verifyLocalMediaSource,f.briefStore)).status,"unavailable");
    const snapshot = structuredClone(f.request.snapshot);
    snapshot.timeline.clips[0]!.id = "copy";
    assert.equal((await createEditDecisionPlan({...input,snapshot,occurrenceId:"copy"},f.artifacts,verifyLocalMediaSource,f.briefStore)).status,"unavailable");
    const different = {...input,cutRefinement:{guardFrames:2,maxAdjustmentFrames:0}};
    assert.equal((await assertEditDecisionPlanCurrent(different,selected.plan,f.artifacts,verifyLocalMediaSource,f.briefStore)).status,"stale");
    const brief = {...input.brief,requiredContent:["opening"],sourceCoverage:[{requirement:"opening",sourceId:"m",
      sourceDigest:f.request.speechContext.source.sourceDigest,start:0,end:1.2}]};
    const store = new JsonCreativeBriefStore(join(f.dir,"take-coverage.json"));
    const draft = await store.create("p",brief);
    await store.accept("p",draft.digest);
    const required = {...input,brief,accepted:acceptCreativeBrief(brief)};
    assert.equal((await createEditDecisionPlan(required,f.artifacts,verifyLocalMediaSource,store)).status,"unavailable");
    const reviewed = await createEditDecisionPlan({...required,takeReview:{}},f.artifacts,verifyLocalMediaSource,store);
    assert.equal(reviewed.status,"available",JSON.stringify(reviewed));
    if (reviewed.status === "available") assert.deepEqual(reviewed.plan.decisions.find(d=>d.kind==="take-review")?.group.actions,["keep-all","reject"]);
    await f.index.save(f.record);
    const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    assert.equal((await createEditDecisionPlan({...input,speechRef,vadRef},f.artifacts,verifyLocalMediaSource,f.briefStore)).status,"unavailable");
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("unsupported VAD on the retained suffix blocks a take, even away from the proposed edges", async () => {
  const tokens = ["Start.","We","need...","We","need","a","break.","Next."];
  const f = await takeFixture(tokens);
  try {
    const words = tokens.map((text,i) => ({text,start:(i*6+2)/10,end:(i*6+5)/10,confidence:0.98}));
    const vadSegments = words.map(({start,end},i) => ({start,end,kind:"speech" as const,confidence:i === 6 ? 0.2 : 0.99}));
    await f.index.save({...f.record,speech:{...f.record.speech,words,vadSegments}});
    const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    const result = await createEditDecisionPlan({...f.request,speechRef,vadRef,takeReview:{}},f.artifacts,verifyLocalMediaSource,f.briefStore);
    assert.equal(result.status,"available");
    if (result.status !== "available") return;
    const group = result.plan.decisions.find(d=>d.kind==="take-review")?.group;
    assert.deepEqual(group?.actions,["keep-all","reject"]);
    assert.ok(group?.reasons.some(reason => reason.includes("VAD")));
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("a retake that exceeds either comparison boundary cannot be selected based on its shared prefix", async () => {
  const twelve = "We will always be able to process the requested materials by Friday".split(" ");
  const complete = [...twelve.slice(0,-1),"Friday."];
  for (const tokens of [
    ["Start.",...complete,"Retake.",...twelve,"unless","conditions","change.","Next."],
    ["Start.","Perhaps",...complete,"Retake.",...complete,"Next."],
  ]) {
    const f = await takeFixture(tokens);
    try {
      const result = await f.run();
      assert.equal(result.status,"available",JSON.stringify(result));
      if (result.status !== "available") return;
      const group = result.plan.decisions.find(d=>d.kind === "take-review")?.group;
      assert.ok(group);
      assert.deepEqual(group.actions,["keep-all","reject"]);
      assert.ok(group.reasons.some(reason=>reason.includes("incomplete")));
    } finally { await rm(f.dir,{recursive:true,force:true}); }
  }
});

test("post-edit pacing uses the new adjacency and authorizes one whole, guarded removal", async () => {
  for (const [tokens, action] of [
    [["Here.","I","wa-","I","want","tea.","Done."],"retain-second"],
    [["今日は。","えっと","続けます。"],"remove-filler"],
    [["First.","Now.","Retake.","Now.","Done."],"retain-first"],
    [["First.","Now.","Retake.","Now.","Done."],"retain-second"],
  ] as const) {
    const f = await takeFixture([...tokens]);
    try {
      const review = await f.run();
      assert.equal(review.status,"available");
      if (review.status !== "available") continue;
      const group = review.plan.decisions.find(d=>d.kind==="take-review")?.group;
      assert.ok(group && group.actions.includes(action),JSON.stringify(group));
      const selection = {groupId:group.id,action};
      const pacing = {minimumGapSeconds:0.6,targetPauseSeconds:0.3};
      const request = {...f.request,takeReview:{selection,pacing}};
      const reads: number[] = [];
      const plan = await createEditDecisionPlan(request,f.artifacts,verifyLocalMediaSource,f.briefStore,async input=>{
        assert.equal(input.preserveChannels,true);
        reads.push(input.duration);
        return quietCutReader();
      });
      assert.equal(plan.status,"available");
      if (plan.status !== "available") continue;
      const cuts = plan.plan.decisions.filter(d=>d.kind==="agent-cut");
      assert.equal(cuts.length,1);
      const cut = cuts[0]!;
      assert.ok(cut.pacing);
      assert.equal(cut.pacing.kind,"sentence-break");
      assert.equal(reads.length,2);
      assert.match(plan.plan.warnings.join(" "),/Decoded peaks/);
      assert.doesNotMatch(plan.plan.warnings.join(" "),/Pause recommendations require a separate plan|Audio silence measurements/);
      const before = cut.pacing.takeOnlyRange;
      assert.deepEqual([Math.round((before.start-cut.range.start)*10),Math.round((cut.range.end-before.end)*10)],[2,1]);
      assert.deepEqual([cut.pacing.originalSeconds,cut.pacing.removedSeconds,cut.pacing.remainingSeconds].map(x=>Math.round(10*x)),[6,3,3]);
      assert.equal(cut.pacing.downstreamShiftSeconds,cut.range.start-cut.range.end);
      assert.equal(cut.refinement?.affectedWords.filter(w=>w.disposition==="requested-removal").length,action==="remove-filler"?1:2);
      assert.equal((await assertEditDecisionPlanCurrent({...request,takeReview:{selection}},plan.plan,f.artifacts,
        verifyLocalMediaSource,f.briefStore,quietCutReader)).status,"stale");
      assert.equal((await assertEditDecisionPlanCurrent(request,plan.plan,f.artifacts,
        verifyLocalMediaSource,f.briefStore,async()=>({peak:0.01,rms:0.003,channels:2}))).status,"stale");
    } finally {await rm(f.dir,{recursive:true,force:true});}
  }
});

test("post-edit pacing preserves hesitation, emphasis, protected or uncertain gaps and respects frame guards",async()=>{
  for(const [left,policy,signal,expected] of [
    ["Well",{},true,"hesitation"],["Well…",{includeHesitations:true},true,"protected"],
    ["Well!",{includeHesitations:true},true,"protected"],["Well.",{protectedRanges:[{start:0.55,end:0.6}]},true,"protected"],
    ["Well.",{},false,"uncertain"],["Well.",{minimumGapSeconds:0.61},true,"sentence-break"],
    ["Well.",{targetPauseSeconds:0.1},true,"uncertain"],["Well",{includeHesitations:true},true,"within-sentence"],
    ["Well.",{targetPauseSeconds:0.59},true,"sentence-break"],
  ] as const) {
    const f = await takeFixture([left,"um","continue."]);
    try {
      const review = await f.run();
      assert.equal(review.status,"available");
      if(review.status!=="available") continue;
      const group = review.plan.decisions.find(d=>d.kind==="take-review")?.group;
      assert.ok(group);
      const pacing = {minimumGapSeconds:0.6,targetPauseSeconds:0.3,...policy,protectedRanges:"protectedRanges" in policy ? [...policy.protectedRanges] : []};
      const selection = {groupId:group.id,action:"remove-filler" as const};
      const request = {...f.request,takeReview:{selection,pacing}};
      const plan = await createEditDecisionPlan(request,f.artifacts,verifyLocalMediaSource,f.briefStore,signal?quietCutReader:undefined);
      assert.equal(plan.status,"available");
      if(plan.status!=="available") continue;
      const cut = plan.plan.decisions.find(d=>d.kind==="agent-cut");
      assert.ok(cut?.pacing);
      assert.equal(cut.pacing.kind,expected);
      if(expected!=="within-sentence") assert.deepEqual([cut.range.start,cut.range.end],[0.8,1.1]);
      else assert.ok(cut.pacing.removedSeconds>0);
    } finally {await rm(f.dir,{recursive:true,force:true});}
  }
});

test("post-edit pacing protects both sides of the new join, even when an extra frame looks silent",async()=>{
  const f=await fixture();
  try {
    const words=["First.","um","next."].map((text,index)=>({text,start:1+index*2,end:1.5+index*2,confidence:0.99}));
    const speech=words.map(({start,end})=>({kind:"speech" as const,start,end}));
    for (const [sound,expected] of [
      ["breath","breath"],["speech","possible-speech"],["music","music"],["silence","uncertain"],["noisy","uncertain"],["unreliable","uncertain"],
    ] as const) {
      const extra=sound==="music" || sound==="noisy" || sound==="unreliable" ? [] : [{kind:sound,start:3.9,end:4.1}];
      const silenceSegments=sound==="unreliable" ? [{kind:"silence" as const,start:1.5,end:3,confidence:0.1},
        {kind:"silence" as const,start:3.5,end:5,confidence:0.1}] : [];
      await f.index.save({...f.record,speech:{...f.record.speech,words,silenceSegments,vadSegments:[...speech,...extra].sort((a,b)=>a.start-b.start)}});
      const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
      const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
      const snapshot=structuredClone(f.request.snapshot);
      if(sound==="music") Object.assign(snapshot.timeline.clips[0]!,{role:"music"});
      if(sound==="unreliable") {
        const uncertain=await createEditDecisionPlan({...f.request,snapshot,speechRef,vadRef,
          pausePolicy:{minimumGapSeconds:1,targetPauseSeconds:0.6,includeHesitations:true}},
          f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
        assert.equal(uncertain.status,"available");
        if(uncertain.status==="available") {
          assert.equal(uncertain.plan.decisions.filter(d=>d.kind==="cut-unavailable" && d.pause?.kind==="uncertain").length,2);
          assert.equal(uncertain.plan.decisions.some(d=>d.kind==="cut"),false);
        }
      }
      const input={...f.request,snapshot,speechRef,vadRef,takeReview:{}};
      const review=await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore);
      assert.equal(review.status,"available");
      if(review.status!=="available") continue;
      const group=review.plan.decisions.find(d=>d.kind==="take-review")?.group;
      assert.ok(group);
      const selection={groupId:group.id,action:"remove-filler" as const};
      const pacing={minimumGapSeconds:1,targetPauseSeconds:0.6};
      const result=await createEditDecisionPlan({...input,takeReview:{selection,pacing}},f.artifacts,verifyLocalMediaSource,
        f.briefStore,async({start})=>({peak:sound==="noisy" && start>=3.5?0.01:0,rms:0,channels:2}));
      assert.equal(result.status,"available");
      if(result.status!=="available") continue;
      const cut=result.plan.decisions.find(d=>d.kind==="agent-cut");
      assert.ok(cut?.pacing);
      assert.equal(cut.pacing.kind,expected);
      assert.equal(cut.pacing.removedSeconds,0);
      assert.deepEqual([cut.range.start,cut.range.end],[3,3.5]);
      assert.equal((await createEditDecisionPlan({...input,takeReview:{selection,pacing:{...pacing,protectedRanges:[{start:3,end:3.1}]}}},
        f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader)).status,"unavailable");
    }
  } finally {await rm(f.dir,{recursive:true,force:true});}
});

test("post-edit pacing preserves a repeated word despite punctuation and case changes",async()=>{
  for(const tokens of [["Go.","um","Go"],["Very","um","very."],["本当に","えっと","本当に。"]]) {
    const f=await takeFixture(tokens);
    try {
      const review=await f.run();
      assert.equal(review.status,"available");
      if(review.status!=="available") continue;
      const group=review.plan.decisions.find(d=>d.kind==="take-review")?.group;
      assert.ok(group);
      const takeReview={selection:{groupId:group.id,action:"remove-filler" as const},
        pacing:{minimumGapSeconds:0.6,targetPauseSeconds:0.3,includeHesitations:true}};
      const result=await createEditDecisionPlan({...f.request,takeReview},f.artifacts,verifyLocalMediaSource,f.briefStore,quietCutReader);
      assert.equal(result.status,"available");
      if(result.status!=="available") continue;
      const cut=result.plan.decisions.find(d=>d.kind==="agent-cut");
      assert.equal(cut?.pacing?.kind,"protected");
      assert.equal(cut?.pacing?.removedSeconds,0);
    } finally {await rm(f.dir,{recursive:true,force:true});}
  }
});

test("take review exposes conflicting source observations without manufacturing a restart", async () => {
  const f = await fixture();
  try {
    const run = async (ranges: number[][], tokens: [string, number, number][], minimumUncoveredSeconds?: number) => {
      const words = tokens.map(([text,start,end]) => ({text,start,end,confidence:0.91}));
      const vadSegments = ranges.map(([start,end]) => ({start:start!,end:end!,kind:"speech" as const}));
      await f.index.save({...f.record,speech:{...f.record.speech,words,vadSegments}});
      const speechRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
      const vadRef = await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
      const takeReview = { ...(minimumUncoveredSeconds !== undefined ? {minimumUncoveredSeconds} : {}) };
      const result = await createEditDecisionPlan({...f.request,speechRef,vadRef,takeReview},f.artifacts,verifyLocalMediaSource,f.briefStore);
      assert.equal(result.status,"available",JSON.stringify(result));
      assert.ok(!result.plan.decisions.some(d=>d.kind==="agent-cut" || d.kind==="cut"));
      const report = result.plan.decisions.find(d=>d.kind==="speech-evidence");
      assert.ok(report);
      assert.equal(report.analysisRef.artifactDigest,speechRef.artifactDigest);
      assert.equal(report.occurrenceId,"clip");
      assert.deepEqual(report.words,words);
      assert.deepEqual(report.vadSegments,vadSegments);
      if (tokens[0]?.[0]==="Maybe…") {
        assert.deepEqual(report.unresolvedInterruptions,[{wordIndex:0,sourceRange:{start:1,end:1.3}}]);
        assert.ok(!result.plan.decisions.some(d=>d.kind==="take-review"));
      }
      return report.conflicts.map(c=>[c.reason,c.sourceRange.start,c.sourceRange.end]);
    };
    assert.deepEqual(await run([[0.194,2.398],[3.49,4.126],[5.378,7.518]],
      [["Room.",0,2.3],["They",3.08,4.02],["a",4.02,6.18],["short",6.18,7.32]]),
      [["word-crosses-gap",4.126,5.378]]);
    assert.deepEqual(await run([[0.322,1.726],[3.682,4.094],[5.634,7.07]],
      [["橋が長いです",0,1.7],["木",4.54,5.22],["が",5.22,5.9],["多いですね",5.9,6.82]]),
      [["untranscribed-speech",3.682,4.094],["word-outside-speech",4.54,5.22]]);
    assert.deepEqual(await run([[1,2],[7,8]],[["Hello.",1,2],["Again.",7,8]]),[]);
    assert.deepEqual(await run([[1,2],[5.5,6]],[["Before.",1,2],["Again.",2.5,6]]),[["word-crosses-gap",2.5,5.5]]);
    assert.deepEqual(await run([[1,2],[5.5,6]],[["Before.",1,5],["Again.",5.5,6]]),[["word-crosses-gap",2,5]]);
    assert.deepEqual(await run([[1,2]],[["Yes",1,1.4]]),[["partial-transcript",1.4,2]]);
    assert.deepEqual(await run([[1,1.2]],[]),[]);
    assert.deepEqual(await run([[1,1.2]],[],0.15),[["untranscribed-speech",1,1.2]]);
    assert.deepEqual(await run([],[]),[]);
    assert.deepEqual(await run([[1,1.3],[2,2.6]],[["Maybe…",1,1.3],["Later.",2,2.6]]),[]);
    assert.deepEqual(await run([],[["quiet",1,1.3]]),[["word-outside-speech",1,1.3]]);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("reviewed words persist on one occurrence, preserve the provider and retire previous plans", async () => {
  const f = await takeFixture(["Today.","I","went…","I","went","home."]);
  try {
    const { HeadlessDecisionPlanService } = await import("../../../apps/mcp-server/src/headless-decision-plan.js");
    const { JsonSpeechReviewStore } = await import("../../../packages/runtime/src/application/speech-review-store.js");
    const { snapshot, brief: _brief, accepted: _accepted, speechContext, vadContext: _vad, ...input } = f.request;
    snapshot.timeline.clips.push({...snapshot.timeline.clips[0]!,id:"another",start:10,startTime:{value:"10",timescale:"1"}});
    snapshot.timeline.duration=20;
    const open = () => new HeadlessDecisionPlanService({
      readProject:async()=>structuredClone(snapshot),storeForProject:()=>f.briefStore,
      artifacts:f.artifacts,index:f.index,currentProvider:()=>speechContext.provider,
      verifySource:verifyLocalMediaSource,reviews:new JsonSpeechReviewStore(f.dir,f.artifacts),
    });
    const request = {...input,takeReview:{}};
    const planned = async (occurrenceId = "clip") => {
      const result = await open().plan({...request,occurrenceId});
      assert.equal(result.status,"available",JSON.stringify(result));
      return result.plan;
    };
    const before = await planned();
    const other = await planned("another");
    const original = before.decisions.find(d=>d.kind==="speech-evidence")!;
    const group = before.decisions.find(d=>d.kind==="take-review")!.group;
    const selected = {...request,takeReview:{selection:{groupId:group.id,action:"retain-second" as const}}};
    const proposed = await open().plan(selected);
    assert.equal(proposed.status,"available");
    const bytes = await f.artifacts.get(input.speechRef.artifactDigest);
    const words = structuredClone(original.words);
    words[0]!.text="Yesterday.";
    await assert.rejects(open().reviewSpeech(request,before.planDigest,[...words,{...words[0]!,start:11,end:12}]), /INVALID/);
    assert.deepEqual(await planned(),before);
    const review = await open().reviewSpeech(request,before.planDigest,words);
    const updated = await planned();
    assert.notEqual(updated.planDigest,before.planDigest);
    assert.deepEqual(await planned("another"),other);
    const evidence = updated.decisions.find(d=>d.kind==="speech-evidence")!;
    assert.deepEqual(evidence.words,original.words);
    assert.deepEqual(evidence.correction,review);
    assert.deepEqual(evidence.correction?.words,words);
    assert.equal(evidence.correction?.originalArtifactDigest,input.speechRef.artifactDigest);
    assert.deepEqual(await f.artifacts.get(input.speechRef.artifactDigest),bytes);
    assert.equal((await open().plan(selected)).status,"unavailable");
    await assert.rejects(open().reviewSpeech(request,before.planDigest,words),/STALE_DECISION_PLAN/);
    await assert.rejects(open().executeAcceptedPlan(selected,proposed.plan.planDigest,
      async()=>assert.fail("stale approval executed"),async()=>{}),/STALE_DECISION_PLAN/);
    await open().reviewSpeech(request,updated.planDigest,null);
    const reverted = await planned();
    assert.notEqual(reverted.planDigest,before.planDigest);
    assert.equal(reverted.decisions.find(d=>d.kind==="speech-evidence")!.correction?.previousReviewDigest,review.digest);
    assert.equal((await open().plan(selected)).status,"unavailable");
    await f.index.save(f.record);
    assert.equal((await open().plan(request)).status,"unavailable");
    await assert.rejects(open().reviewSpeech(request,reverted.planDigest,words),/STALE_DECISION_PLAN/);
  } finally { await rm(f.dir,{recursive:true,force:true}); }
});

test("reviewed quiet VAD padding can inform pacing while every detected speech frame stays protected", async () => {
  const f=await fixture();
  try {
    const words=["First.","um","next."].map((text,index)=>({text,start:1+index*2,end:1.5+index*2,confidence:0.99}));
    const speech=words.map(({start,end})=>({kind:"speech" as const,start,end}));
    speech[0]!.end = 1.65;
    // 5 - 4.85 is fractionally greater than 0.15 in binary floating point.
    speech[2]!.start = 4.85;
    await f.index.save({...f.record,speech:{...f.record.speech,words,vadSegments:speech}});
    const speechRef=await pinAnalysisEvidence(f.index,f.artifacts,f.request.speechContext,verifyLocalMediaSource);
    const vadRef=await pinAnalysisEvidence(f.index,f.artifacts,f.request.vadContext,verifyLocalMediaSource);
    const run=async (reviewed:boolean,peak:number,protectedPause=false,reviewedWords=words) => {
      const reviewedSpeech=reviewed ? {words:reviewedWords,originalArtifactDigest:speechRef.artifactDigest,
        digest:"sha256:"+"1".repeat(64),reviewedPlanDigest:"sha256:"+"2".repeat(64)} : undefined;
      const input={...f.request,speechRef,vadRef,reviewedSpeech,takeReview:{}};
      const review=await createEditDecisionPlan(input,f.artifacts,verifyLocalMediaSource,f.briefStore);
      assert.equal(review.status,"available");
      const groupId=review.plan.decisions.find(d=>d.kind==="take-review")!.group.id;
      const selection={action:"remove-filler" as const,groupId};
      const pacing={minimumGapSeconds:1,targetPauseSeconds:0.6,
        ...(protectedPause ? {protectedRanges:[{start:1.55,end:1.58}]} : {})};
      const result=await createEditDecisionPlan({...input,takeReview:{selection,pacing}},
        f.artifacts,verifyLocalMediaSource,f.briefStore,async ({duration})=>({peak:duration<0.2?peak:0,rms:0,channels:1}));
      assert.equal(result.status,"available",JSON.stringify(result));
      return result.plan.decisions.find(d=>d.kind==="agent-cut")!;
    };
    const quiet=await run(true,0);
    assert.equal(quiet.pacing?.kind,"sentence-break");
    assert.match(quiet.candidate.evidence.join(" "),/Reviewer-supplied words/);
    assert.match(quiet.candidate.evidence.join(" "),/Reviewed speech bounds/);
    assert.doesNotMatch(quiet.candidate.evidence.join(" "),/recognized words|VAD reports speech/);
    assert.ok(quiet.candidate.evidence.some(item=>item.includes("sha256:"+"1".repeat(64))));
    assert.ok(quiet.range.start > speech[0]!.end && quiet.range.end < speech[2]!.start);
    assert.equal(quiet.pacing?.reviewedMargins?.length,2);
    const shorter=structuredClone(words);
    shorter[2]!.start=5.001;
    for(const cut of [await run(false,0),await run(true,0.01),await run(true,0,true),await run(true,0,false,shorter)]) {
      assert.equal(cut.pacing?.removedSeconds,0);
    }
  } finally {await rm(f.dir,{recursive:true,force:true});}
});


test("reviewed speech extension respects the exact cap and cannot span breaths, silence or another phrase", async () => {
  const { reviewedSpeechBounds } = await import("../../../packages/runtime/src/planning/speech-evidence.js");
  const vad = [{kind:"speech" as const,start:1.85,end:2.25,confidence:0.7}];
  const words = [{start:1.5,end:2.6,text:"Here.",confidence:0.99}];
  assert.deepEqual(reviewedSpeechBounds(words,vad,[]),[{...vad[0],start:1.5,end:2.6}]);
  assert.deepEqual(reviewedSpeechBounds([{...words[0]!,start:1.499}],vad,[]),vad);
  assert.deepEqual(reviewedSpeechBounds(words,vad,[{start:1.6,end:1.7}]),vad);
  for (const kind of ["breath","silence","speech"] as const) {
    const segments = [{kind,start:1.4,end:1.7},...vad];
    assert.deepEqual(reviewedSpeechBounds(words,segments,[]),segments);
  }
});

test("visual ranking binds safe removals to the current repeated occurrence and rejects stale refs", async () => {
  const f = await fixture();
  try {
    const { source, revision } = f.request.speechContext;
    const provider = { ...f.request.speechContext.provider, id: "visual" };
    const range = { start: 0, end: 10 };
    const visualContext = { kind: "visual" as const, source, revision, provider, range };
    await f.index.save({ ...f.record, analysis: [...f.record.analysis,
      { capability: "visual", status: "analyzed", provenance: { source, analyzer: provider, ranges: [range] } }],
      visual: { provider, revision, sourceIdentity: source, sourceTimebase: { value: "1", timescale: "30" },
        requestedRange: range, coverageProvenance: "provider",
        sampling: { intervalSeconds: 1, framesSampled: 10, maxFrames: 10, observedRange: range, truncated: false, sceneChanges: true },
        keyframes: Array.from({ length: 10 }, (_, time) => ({ time, source: "frame" + time })),
        subjects: [{ id: "a", label: "speaker", start: 2, end: 4, confidence: 0.92 }],
        scenes: [{ id: "one", start: 0, end: 3, label: "talking", confidence: 0.9 },
          { id: "two", start: 3, end: 10, label: "turning", confidence: 0.9, cut: true, motion: { score: 0.92, label: "high" } }] } });
    const visualRef = await pinAnalysisEvidence(f.index, f.artifacts, visualContext, verifyLocalMediaSource);
    const request = { ...f.request, visualRef, visualContext };
    const run = () => createEditDecisionPlan(request, f.artifacts, verifyLocalMediaSource, f.briefStore);
    const first = await run();
    assert.equal(first.status, "available");
    if (first.status !== "available") return;
    const review = first.plan.visualRanking![0]!;
    assert.equal(review.occurrenceId, "clip");
    assert.ok(review.reasons.some(reason => reason.code === "SCENE_CHANGE"));
    assert.equal(review.ref.artifactDigest, visualRef.artifactDigest);
    assert.ok(review.sourceRange.start > 2 && review.sourceRange.end < 4);
    const timeline = request.snapshot.timeline;
    timeline.clips.unshift({ ...timeline.clips[0]!, id: "later", start: 10, startTime: { value: "10", timescale: "1" } });
    timeline.duration = 20;
    request.occurrenceId = "later";
    const second = await run();
    assert.equal(second.status, "available");
    if (second.status !== "available") return;
    assert.equal(second.plan.visualRanking![0]!.occurrenceId, "later");
    assert.equal(second.plan.visualRanking![0]!.sequenceRange.start, review.sequenceRange.start + 10);
    request.visualRef = { ...visualRef, revision: { ...revision, sequence: 99 } };
    assert.equal((await run()).status, "unavailable");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("visual tie breaks retain exclusions, partial coverage and deliberate blur", async () => {
  const { reviewVisualAlternatives } = await import("../../../packages/runtime/src/planning/visual-ranking.js");
  const f = await fixture();
  try {
    const candidate = (start: number) => ({ inputDigest: "in", occurrenceId: "c", sourceRange: { start, end: start + 1 },
      sequenceRange: { start: start + 5, end: start + 6 }, confidence: 0.9, rationale: "speech pause",
      evidence: ["speech margins"], reviewRequired: true as const });
    const ref = { ...f.request.speechRef, kind: "visual" as const };
    const ranked = reviewVisualAlternatives({
      sampling: { intervalSeconds: 0.5, maxFrames: 8, framesSampled: 8, observedRange: { start: 0, end: 4 }, truncated: true, sceneChanges: true },
      scenes: [{ id: "moving", start: 0, end: 1, motion: { score: 0.9, label: "high" }, confidence: 0.9 },
        { id: "soft", start: 1, end: 4, confidence: 0.8 }],
      subjects: [], keyframes: [], quality: [{ start: 1, end: 2, kind: "blur", reason: "deliberate", confidence: 0.98 }],
    }, ref, [{ candidate: candidate(0) }, { candidate: candidate(1) }, { candidate: candidate(4) },
      { candidate: candidate(2), excluded: "Protect brief" }]);
    assert.deepEqual(ranked.map(row => row.sourceRange.start), [1, 4, 0, 2]);
    assert.equal(ranked[0]!.score, 0.9);
    assert.equal(ranked[1]!.reasons[0]!.code, "VISUAL_GAP");
    assert.equal(ranked[3]!.score, null);
    const separated = reviewVisualAlternatives({ sampling: ranked[0]!.sampling, keyframes: [],
      scenes: [{ id: "wide", start: 0, end: 0.5, confidence: 1, framing: "wide" },
        { id: "detail", start: 0.5, end: 1, confidence: 1, framing: "close-up" }],
      subjects: [{ id: "person", label: "person", confidence: 1, start: 0, end: 0.5 }],
    }, ref, [{ candidate: candidate(0) }]);
    assert.equal(separated[0]!.score, 0.9);
    assert.equal(ranked[3]!.reasons[0]!.code, "PROTECTED");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
