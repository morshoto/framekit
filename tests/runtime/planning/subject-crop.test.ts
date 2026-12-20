import test from "node:test";
import assert from "node:assert/strict";
import type { TimelineIr, AnalysisRef, VisualAnalysis } from "@framekit/runtime";
import { previewSubjectCrops } from "../../../packages/runtime/src/visual/subject-crop.js";

const t = (value: number, timescale = 1) => ({ value: String(value), timescale: String(timescale) });
const revision = { id: "r", sequence: 1, timestamp: "2026-01-01T00:00:00Z" };
const source = { mediaId: "a", source: "file.mov", sourceDigest: "a".repeat(64), duration: 4, mediaKind: "video" as const };
const provider = { id: "vision", provider: "fixture", version: "1", model: "mock", configurationDigest: "config" };
const range = { start: 0, end: 4 };
const ref: AnalysisRef = { schemaVersion: 1, source, provider, revision, analysisRevision: revision, artifactDigest: "sha256:" + "b".repeat(64), kind: "visual", range };
const visual: VisualAnalysis = {
  sampling: { maxFrames: 4, framesSampled: 4, intervalSeconds: 1, observedRange: range, truncated: false, sceneChanges: true },
  coverageProvenance: "provider", sourceIdentity: source, provider, revision, requestedRange: range, sourceTimebase: t(1, 24),
  scenes: [{ id: "c", start: 2, end: 4, cut: true, confidence: .95 }],
  subjects: [0, 1, 2].map(start => ({ id: String(start), start, end: start+1, label: "face", confidence: .9,
    box: { x: start === 2 ? .9 : .4, y: .3, width: .1, height: .2 } })),
  keyframes: [0, 1, 2, 3].map(time => ({ time, source: String(time) })),
};
const timeline: TimelineIr = {
  schemaVersion: 1, project: { id: "p", name: "p" }, revision,
  resources: [{ id: "a", name: "Camera", source: source.source, sourceKind: "local-file", sourceDigest: source.sourceDigest, mediaKind: "video",
    metadata: { durationTime: t(4), streams: [{ kind: "video", width: 1920, height: 1080, frameRate: t(24) }] } }],
  sequence: { id: "seq", name: "seq", durationTime: t(5), frameDuration: t(1001, 30000), frameGridOrigin: t(1, 100),
    occurrences: [3, 0].map((start, i) => ({ id: String(i), name: "clip", mediaId: "a", startTime: t(start), durationTime: t(2), sourceStartTime: i ? t(2) : t(1, 2), track: 0 })),
    markers: [], captions: [], storyElements: [] },
};

test("subject crop maps trimmed repeated occurrences to the first supported frame with explicit signed error", () => {
  const before = structuredClone(timeline);
  const result = previewSubjectCrops(timeline, ref, visual, "9:16");
  assert.equal(result.previewOnly, true);
  assert.deepEqual(timeline, before);
  assert.equal(result.analysisRef.artifactDigest, ref.artifactDigest);
  assert.deepEqual(result.segments.map(s => s.occurrenceId), ["1", "1", "0", "0", "0"]);
  const [edge, lost, center] = result.segments;
  assert.equal(edge!.crop!.width, 81/256);
  assert.equal(edge!.crop!.x, 1 - 81/256);
  assert.deepEqual(edge!.timelineStart, t(0));
  assert.deepEqual(edge!.frame?.time, t(1, 100));
  assert.deepEqual(edge!.frame?.error, t(1, 100));
  assert.ok(edge!.warnings.includes("SAFE_ZONE_EXCEEDED"));
  assert.ok(edge!.warnings.includes("SHOT_CHANGE"));
  assert.ok(lost!.warnings.includes("TRACK_GAP_OR_OCCLUSION"));
  assert.equal(lost!.crop, undefined);
  assert.deepEqual(center!.sourceStart, t(1, 2));
  assert.deepEqual(center!.timelineStart, t(3));
  assert.equal(center!.frame!.index, 90);
  assert.equal(center!.crop!.x, .45-81/512);
});

test("subject crop abstains on weak, ambiguous, unsupported and subframe samples, checks stale identity", () => {
  const track = visual.subjects[0]!;
  for (const [subjects, reason] of [
    [[{ ...track, confidence: .3 }], "LOW_CONFIDENCE"],
    [[track, { ...track, id: "other" }], "MULTIPLE_SUBJECTS"],
    [[{ ...track, box: undefined }], "TRACK_GAP_OR_OCCLUSION"],
    [[{ ...track, start: .5, end: .501 }], "NO_SUPPORTED_FRAME"],
  ] as const) {
    const result = previewSubjectCrops(timeline, ref, { ...visual, subjects: [...subjects] }, "1:1");
    assert.equal(result.status, "UNAVAILABLE");
    assert.equal(result.reason, reason === "NO_SUPPORTED_FRAME" ? reason : "NO_SUPPORTED_SUBJECT");
    assert.ok(result.segments.some(segment => segment.warnings.includes(reason)));
    assert.ok(result.segments.every(segment => !segment.crop));
  }
  assert.throws(() => previewSubjectCrops(timeline, { ...ref, revision: { ...revision, sequence: 2 } }, visual, "9:16"), /STALE/);
  assert.throws(() => previewSubjectCrops(timeline, { ...ref, source: { ...source, sourceDigest: "other" } }, visual, "9:16"), /STALE/);
  const unplaced = structuredClone(timeline);
  unplaced.sequence.occurrences = [];
  const proposal = previewSubjectCrops(unplaced, ref, visual, "4:5");
  assert.equal(proposal.segments[0]?.timelineStart, undefined);
  assert.equal(proposal.segments[0]?.crop?.width, .45);
  assert.ok(proposal.segments[0]?.warnings.includes("SOURCE_ONLY"));
});

test("fractional presentation ticks remain on their original grid, existing transforms are not compounded", () => {
  const project = structuredClone(timeline);
  const occurrence = { ...project.sequence.occurrences[0]!, startTime: t(0), sourceStartTime: t(0) };
  project.sequence.occurrences = [occurrence];
  delete project.sequence.frameGridOrigin;
  const track = { ...visual.subjects[0]!, start: 1001 / 30000 };
  const observations = { ...visual, subjects: [track], sourceTimebase: t(1, 30000) };
  const result = previewSubjectCrops(project, ref, observations, "9:16");
  assert.equal(result.segments.find(s => s.crop)?.frame?.index, 1);
  assert.deepEqual(result.segments.find(s => s.crop)?.frame?.error, t(0));
  occurrence.transform = { scaleX: 1.2, scaleY: 1.2 };
  const transformed = previewSubjectCrops(project, ref, observations, "9:16");
  assert.equal(transformed.status, "UNAVAILABLE");
  assert.equal(transformed.reason, "EXISTING_TRANSFORM");
});

test("a sparse source box is not projected across a shot change or outside the pinned interval", () => {
  const track = { ...visual.subjects[0]!, end: 3 };
  const result = previewSubjectCrops(timeline, { ...ref, range: { start: 1, end: 2.25 } }, { ...visual, subjects: [track] }, "9:16");
  assert.equal(result.segments.length, 3);
  assert.equal(result.segments.filter(s => s.crop).length, 1);
  assert.deepEqual(result.segments[0]!.sourceEnd, t(9, 4));
  assert.ok(result.segments[0]!.warnings.includes("TRACK_CROSSES_CUT"));
  assert.deepEqual(result.segments.find(s => s.crop)?.sourceStart, t(1));
});

test("a nonzero resource clock maps absolute trims back to decoded source seconds", () => {
  const project = structuredClone(timeline);
  project.resources[0]!.sourceRange = { start: t(3600), duration: t(4) };
  for (const occurrence of project.sequence.occurrences) occurrence.sourceStartTime = occurrence.id === "0" ? t(7201, 2) : t(3602);
  const preview = previewSubjectCrops(project, ref, visual, "9:16");
  assert.deepEqual(preview.segments, previewSubjectCrops(timeline, ref, visual, "9:16").segments);
});

test("a nearby same-shot subject may suggest more context without filling gaps or replacing the centered crop", () => {
  const unplaced = structuredClone(timeline);
  unplaced.sequence.occurrences = [];
  const object = { id: "object", label: "tool", start: 0, end: .125, confidence: .9,
    box: { x: .5, y: 0, width: .3, height: .5 } };
  const operator = { id: "operator", label: "hand", start: 1, end: 1.125, confidence: .85,
    box: { x: .62, y: .03, width: .38, height: .28 } };
  const propose = (second = operator, data = visual, evidence = ref) =>
    previewSubjectCrops(unplaced, evidence, { ...data, subjects: [object, second] }, "9:16").segments;
  const [primary, gap] = propose();
  assert.equal(primary!.crop!.x, .65-81/512);
  const alternative = primary!.contextAlternative!;
  assert.equal(alternative.evidence.id, operator.id);
  assert.ok(Math.abs(alternative.crop.x - (.73-81/512)) < 1e-12);
  assert.ok(alternative.crop.x + alternative.crop.width > .85);
  assert.deepEqual(gap!.warnings, ["SOURCE_ONLY", "TRACK_GAP_OR_OCCLUSION"]);
  assert.equal(gap!.contextAlternative, undefined);
  for (const segments of [
    propose({ ...operator, confidence: .35 }),
    propose({ ...operator, box: { ...operator.box, y: 0, height: .06 } }),
    propose({ ...operator, label: object.label }),
    propose({ ...operator, start: 1.5, end: 1.625 }),
    propose({ ...operator, box: { ...operator.box, x: .05, width: .1 } }),
    propose(operator, { ...visual, scenes: [{ ...visual.scenes[0]!, start: 1 }] }),
    propose(operator, visual, { ...ref, range: { start: 0, end: 1 } }),
  ]) assert.equal(segments[0]!.contextAlternative, undefined);
});
