import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptCreativeBrief, type CreativeBrief } from "../../../packages/runtime/src/planning/creative-brief.js";
import { inspectBriefTimelineCoverage } from "../../../packages/runtime/src/planning/brief-timeline-coverage.js";
import type { TimelineIr } from "../../../packages/runtime/src/timeline/editing-session.js";

const digest = "a".repeat(64);
const brief: CreativeBrief = {
  schemaVersion: 1, id: "interview", version: 1, purpose: { kind: "specified", value: "interview" },
  audience: { kind: "no-preference" }, durationSeconds: { min: 30, max: 60 }, aspectRatio: "16:9",
  theme: "natural", visualDirection: "natural", requiredContent: ["answer"], excludedContent: [],
  speechPolicy: { kind: "no-preference" }, musicPolicy: { kind: "no-preference" }, captionPolicy: { kind: "no-preference" },
  sourceCoverage: [{ requirement: "answer", sourceId: "source", sourceDigest: digest, start: 19.3, end: 42.58 }],
  inferences: [], reviewPrompts: [],
};
const t = (value: number, timescale = 100) => ({ value: String(value), timescale: String(timescale) });
const timeline = {
  schemaVersion: 1, project: { id: "p", name: "P" },
  sequence: { id: "s", name: "S", durationTime: t(3000), frameDuration: t(1, 30),
    occurrences: [
      { id: "a", name: "A", mediaId: "source", role: "video", track: 0, startTime: t(0), sourceStartTime: t(1930), durationTime: t(1000) },
      { id: "b", name: "B", mediaId: "source", role: "video", track: 0, startTime: t(1000), sourceStartTime: t(2930), durationTime: t(1328) },
    ], storyElements: [], markers: [], captions: [] },
  resources: [{ id: "source", name: "Source", mediaKind: "video", source: "/test", sourceKind: "local-file", sourceDigest: digest }],
  revision: { id: "r", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
} as TimelineIr;
const inspect = (tl: TimelineIr, b = brief) => inspectBriefTimelineCoverage(b, acceptCreativeBrief(b), tl);

test("reports exact source coverage across split occurrences, without asserting exported pixels", () => {
  const result = inspect(timeline);
  assert.equal(result.checks[0]?.status, "present");
  assert.match(result.notice, /not.*(render|output)/i);
  const gap = structuredClone(timeline);
  gap.sequence.occurrences[1]!.sourceStartTime = t(2931);
  assert.equal(inspect(gap).checks[0]?.status, "missing");
  const disabled = structuredClone(timeline);
  disabled.sequence.occurrences[1]!.enabled = false;
  assert.equal(inspect(disabled).checks[0]?.status, "missing");
  const beyondEnd = structuredClone(timeline);
  beyondEnd.sequence.occurrences[1]!.startTime = t(2900);
  assert.equal(inspect(beyondEnd).checks[0]?.status, "missing");
});

test("refuses uncertain source identities, unknown source coordinates and stale approval", () => {
  const wrong = structuredClone(timeline);
  wrong.resources[0]!.sourceDigest = "b".repeat(64);
  assert.equal(inspect(wrong).checks[0]?.status, "unavailable");
  const unknown = structuredClone(timeline);
  delete unknown.sequence.occurrences[1]!.sourceStartTime;
  assert.equal(inspect(unknown).checks[0]?.status, "unavailable");
  assert.throws(() => inspectBriefTimelineCoverage({ ...brief, theme: "changed" }, acceptCreativeBrief(brief), timeline), /STALE_BRIEF/);
});

import { planBriefScenes } from "../../../packages/runtime/src/planning/scene-plan.js";
import { planNarrationOverlays } from "../../../packages/runtime/src/planning/narration-overlays.js";

const speech = { occurrenceId: "a", text: "Adjust the grind", requirement: "grind", startFrame: 30, endFrame: 60 };
function dialogue() {
  const project = structuredClone(timeline);
  project.resources[0]!.metadata = { durationTime: t(6000), streams: [{ kind: "video" }, { kind: "audio" }] };
  project.resources.push({ ...project.resources[0]!, id: "grinder", sourceDigest: "b".repeat(64),
    metadata: { durationTime: t(500), streams: [{ kind: "video", frameRate: t(30, 1) }] } });
  return project;
}
const grind = { requirement: "grind", sourceId: "grinder", sourceDigest: "b".repeat(64), start: 2.01, end: 4 };
function events(coverage = [grind]) {
  return planBriefScenes({ ...brief, requiredContent: ["grind"], sourceCoverage: coverage }, t(1, 30));
}

test("aligns a delayed action inward without changing the spoken interval", () => {
  const project = dialogue();
  const before = structuredClone(project);
  const result = planNarrationOverlays(project, events(), [speech], [{ startFrame: 60, endFrame: 70, reason: "face" }]);
  const overlay = result.operations[0]!.occurrence;
  assert.equal(overlay.attachedTo, "a");
  assert.equal(overlay.mediaId, "grinder");
  assert.deepEqual(overlay.sourceStartTime, t(61, 30));
  assert.deepEqual(overlay.startTime, t(30, 30));
  assert.deepEqual(overlay.durationTime, t(30, 30));
  assert.deepEqual(result.placements[0]!.speech, speech);
  assert.deepEqual(result.placements[0]!.evidence, grind);
  assert.deepEqual(project, before);
});

test("a single protected frame or existing title vetoes the entire cutaway", () => {
  const project = dialogue();
  const protectedSpan = { startFrame: 59, endFrame: 70, reason: "face" };
  assert.equal(planNarrationOverlays(project, events(), [speech], [protectedSpan]).gaps[0]!.reason, "protected");
  project.sequence.titles = [{ id: "name", text: "Name", lane: 2, startTime: t(125), durationTime: t(10) }];
  assert.equal(planNarrationOverlays(project, events(), [speech], []).gaps[0]!.reason, "occupied");
});

test("leaves unrelated, ambiguous, short and audible candidates uncovered", () => {
  const project = dialogue();
  for (const coverage of [[], [{ ...grind, requirement: "pour" }], [grind, { ...grind, start: 1 }], [{ ...grind, end: 3 }]]) {
    const result = planNarrationOverlays(project, events(coverage), [speech], []);
    assert.equal(result.operations.length, 0);
    assert.deepEqual(result.gaps[0]!.speech, speech);
  }
  project.resources[1]!.metadata!.streams.push({ kind: "audio" });
  assert.equal(planNarrationOverlays(project, events(), [speech], []).gaps[0]!.reason, "unsupported-source");
});

test("rejects misplaced narration and invalid protection without shifting dialogue", () => {
  const project = dialogue();
  for (const span of [{ ...speech, endFrame: 301 }, { ...speech, occurrenceId: "b" }, { ...speech, endFrame: 30 }]) {
    assert.throws(() => planNarrationOverlays(project, events(), [span], []), /INVALID_NARRATION/);
  }
  assert.throws(() => planNarrationOverlays(project, events(), [speech], [{ startFrame: 20, endFrame: 10, reason: "text" }]), /INVALID_NARRATION/);
  assert.equal(planNarrationOverlays(project, events(), [speech, speech], []).operations.length, 0);
});

test("a transition prevents proposing an unrenderable overlay", () => {
  const project = dialogue();
  project.sequence.transitions = [{ id: "fade", kind: "cross-dissolve", beforeOccurrenceId: "a",
    afterOccurrenceId: "b", durationTime: t(50) }];
  const result = planNarrationOverlays(project, events(), [speech], []);
  assert.equal(result.operations.length, 0);
  assert.equal(result.gaps[0]!.reason, "unsupported-transition");
});
