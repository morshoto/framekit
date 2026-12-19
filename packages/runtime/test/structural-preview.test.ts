import assert from "node:assert/strict";
import test from "node:test";
import type { Clip, ProjectSnapshot } from "../src/domain/project.js";
import {
  assertPrimaryStorylineEditCurrent,
  previewPrimaryStorylineEdit,
  verifyPrimaryStorylineEdit,
  verifyPrimaryStorylineUndo,
  type PrimaryStorylineEdit,
} from "../src/index.js";

const frame = (count: number) => ({ value: String(count * 1001), timescale: "24000" });
// The origin itself is not on a zero-based frame grid.
const point = (count: number) => ({ value: String(17 + count * 1001), timescale: "24000" });
const seconds = (time: ReturnType<typeof frame>) => Number(time.value) / Number(time.timescale);
function clip(id: string, mediaId: string, start: number, length: number, source: number): Clip {
  return {
    id, mediaId, name: "duplicate", track: 0, role: "video",
    start: seconds(point(start)), startTime: point(start), duration: seconds(frame(length)), durationTime: frame(length),
    sourceStartTime: frame(source), sourceStart: seconds(frame(source)),
  };
}
function observed(sequence: number, clips: Clip[], length = 12): ProjectSnapshot {
  return {
    projectId: "project", projectName: "Project",
    revision: { id: "r" + sequence, sequence, timestamp: "2026-01-01T00:00:00Z" },
    timeline: {
      id: "sequence", name: "Sequence", duration: seconds(frame(length)), durationTime: frame(length),
      frameDuration: frame(1), frameGridOrigin: point(0), markers: [], captions: [], clips,
      storyElements: clips.map(({ id, mediaId, start, startTime, duration, durationTime }) =>
        ({ id, mediaId, kind: "asset-clip", start, startTime, duration, durationTime })),
    },
    media: ["one", "two"].map((mediaId, index) => ({
      mediaId, source: "/media/" + mediaId + ".mov", sourceDigest: (index ? "a" : "b").repeat(64),
      mediaKind: "video", sourceRange: { start: frame(2), duration: frame(20) },
    })),
  };
}

const baseline = () => observed(1, [clip("a", "one", 0, 4, 2), clip("b", "two", 4, 6, 3), clip("c", "one", 10, 2, 8)]);
const placement: PrimaryStorylineEdit = {
  kind: "place", occurrenceId: "new", mediaId: "one", name: "duplicate", role: "video",
  start: point(4), sourceStart: frame(12), duration: frame(2),
};
const split: PrimaryStorylineEdit = { kind: "split", occurrenceId: "b", rightOccurrenceId: "right", at: point(6) };
const reorder: PrimaryStorylineEdit = { kind: "reorder", occurrenceId: "b", destination: { kind: "start" } };
const scenarios = [
  { edit: placement, after: () => observed(2, [
    clip("a", "one", 0, 4, 2), clip("new", "one", 4, 2, 12), clip("b", "two", 6, 6, 3), clip("c", "one", 12, 2, 8),
  ], 14), changed: ["new", "b", "c"] },
  { edit: split, after: () => observed(2, [
    clip("a", "one", 0, 4, 2), clip("b", "two", 4, 2, 3), clip("right", "two", 6, 4, 5), clip("c", "one", 10, 2, 8),
  ]), changed: ["b", "right"] },
  { edit: reorder, after: () => observed(2, [
    clip("b", "two", 0, 6, 3), clip("a", "one", 6, 4, 2), clip("c", "one", 10, 2, 8),
  ]), changed: ["b", "a"] },
];
for (const { edit, after, changed } of scenarios) {
  test(edit.kind + " checks the complete projection, stale plans and restoration", () => {
    const before = baseline();
    const plan = previewPrimaryStorylineEdit(before, edit);
    assert.deepEqual(before, baseline());
    assert.equal(plan.authorization, "not-authorized");
    assert.equal(plan.source.mediaId, edit.kind === "place" ? "one" : "two");
    assert.equal(plan.source.sourceDigest, edit.kind === "place" ? "b".repeat(64) : "a".repeat(64));
    assert.deepEqual(plan.affected.map(({ id }) => id), changed);
    assertPrimaryStorylineEditCurrent(plan, structuredClone(before));
    verifyPrimaryStorylineEdit(plan, before, after());
    const restored = observed(3, baseline().timeline.clips);
    verifyPrimaryStorylineUndo(plan, before, after(), restored);
    assert.throws(() => verifyPrimaryStorylineUndo(plan, before, after(), before), /RECOVERY_REQUIRED/);
    restored.timeline.clips[0]!.name = "external";
    assert.throws(() => verifyPrimaryStorylineUndo(plan, before, after(), restored), /RECOVERY_REQUIRED/);
    const tampered = structuredClone(plan);
    tampered.affected[0]!.id = "forged";
    assert.throws(() => assertPrimaryStorylineEditCurrent(tampered, before), /STALE/);
    for (const mutate of [
      (s: ProjectSnapshot) => { s.projectId = "other"; },
      (s: ProjectSnapshot) => { s.timeline.id = "other"; },
      (s: ProjectSnapshot) => { s.revision.sequence++; },
      (s: ProjectSnapshot) => { s.media[0]!.sourceDigest = "f".repeat(64); },
      (s: ProjectSnapshot) => { s.timeline.clips.at(-1)!.gainDb = 1; },
    ]) {
      const current = baseline();
      mutate(current);
      assert.throws(() => assertPrimaryStorylineEditCurrent(plan, current), /STALE/);
    }
  });

  test(edit.kind + " rejects collateral drift, stale revisions, substituted sources and duplicate occurrences", () => {
    const before = baseline();
    const plan = previewPrimaryStorylineEdit(before, edit);
    for (const mutate of [
      (s: ProjectSnapshot) => { s.timeline.id = "other"; },
      (s: ProjectSnapshot) => { s.revision = before.revision; },
      (s: ProjectSnapshot) => { s.revision.id = ""; },
      (s: ProjectSnapshot) => { s.revision.sequence = 1; },
      (s: ProjectSnapshot) => { s.timeline.frameGridOrigin = frame(0); },
      (s: ProjectSnapshot) => { s.media[0]!.source = "/other/one.mov"; },
      (s: ProjectSnapshot) => { s.media[1]!.sourceDigest = "f".repeat(64); },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.id = s.timeline.clips[0]!.id; },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.role = "audio"; },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.sourceStartTime = frame(7); },
      (s: ProjectSnapshot) => { s.timeline.clips.at(-1)!.startTime = point(10 + 1); },
      (s: ProjectSnapshot) => { s.timeline.clips.at(-1)!.gainDb = 2; },
      (s: ProjectSnapshot) => { s.timeline.storyElements[1]!.mediaId = "replacement"; },
    ]) {
      const current = after();
      mutate(current);
      assert.throws(() => verifyPrimaryStorylineEdit(plan, before, current), /RECOVERY_REQUIRED/);
    }
  });
}

test("split requires two uniquely identified halves and exact source continuity", () => {
  const before = baseline();
  const plan = previewPrimaryStorylineEdit(before, split);
  for (const index of [1, 2]) {
    const current = scenarios[1]!.after();
    current.timeline.clips[index]!.sourceStartTime = frame(4);
    current.timeline.clips[index]!.sourceStart = seconds(frame(4));
    assert.throws(() => verifyPrimaryStorylineEdit(plan, before, current), /RECOVERY_REQUIRED/);
  }
  for (const at of [point(4), point(10), frame(6), point(11)]) {
    assert.throws(() => previewPrimaryStorylineEdit(before, { ...split, at }));
  }
  assert.throws(() => previewPrimaryStorylineEdit(before, { ...split, rightOccurrenceId: "a" }));
});

test("placement supports append and an empty storyline, rejects ambiguous destinations and out-of-bounds source ranges", () => {
  for (const before of [baseline(), observed(1, [], 0)]) {
    const count = before.timeline.clips.length ? 12 : 0;
    const plan = previewPrimaryStorylineEdit(before, { ...placement, start: point(count) });
    const after = observed(2, [...before.timeline.clips, clip("new", "one", count, 2, 12)], count + 2);
    verifyPrimaryStorylineEdit(plan, before, after);
  }
  for (const change of [
    { occurrenceId: "a" }, { start: point(5) }, { start: frame(4) }, { start: point(15) },
    { sourceStart: frame(1) }, { sourceStart: frame(21) }, { duration: frame(0) },
    { duration: { value: "1", timescale: "24000" } }, { mediaId: "absent" }, { role: "audio" },
  ]) assert.throws(() => previewPrimaryStorylineEdit(baseline(), { ...placement, ...change } as PrimaryStorylineEdit));
});

test("self reorder never authorizes a write or accepts a changed revision or Undo", () => {
  const before = baseline();
  const plan = previewPrimaryStorylineEdit(before, { ...reorder, destination: { kind: "after", occurrenceId: "a" } });
  assert.deepEqual(plan.affected, []);
  verifyPrimaryStorylineEdit(plan, before, structuredClone(before));
  const advanced = observed(2, before.timeline.clips);
  assert.throws(() => verifyPrimaryStorylineEdit(plan, before, advanced), /RECOVERY_REQUIRED/);
  assert.throws(() => verifyPrimaryStorylineUndo(plan, before, before, advanced), /RECOVERY_REQUIRED/);
});

test("structural previews reject uncertain grids, sources and unsupported storyline structures", () => {
  for (const edit of [placement, split, reorder]) {
    for (const mutate of [
      (s: ProjectSnapshot) => { s.timeline.storyElements.reverse(); },
      (s: ProjectSnapshot) => { s.timeline.clips.reverse(); },
      (s: ProjectSnapshot) => { s.media[1]!.duration = 1; },
      (s: ProjectSnapshot) => { delete s.timeline.frameGridOrigin; },
      (s: ProjectSnapshot) => { delete s.timeline.frameDuration; },
      (s: ProjectSnapshot) => { s.timeline.durationTime = frame(13); s.timeline.duration = seconds(frame(13)); },
      (s: ProjectSnapshot) => { delete s.media[1]!.sourceRange; },
      (s: ProjectSnapshot) => { delete s.media[0]!.sourceDigest; },
      (s: ProjectSnapshot) => { Object.assign(s.media[0]!, { sourceDigest: ["b".repeat(64)] }); },
      (s: ProjectSnapshot) => { s.media[0]!.sourceRange!.duration = frame(6); },
      (s: ProjectSnapshot) => { s.timeline.storyElements[0]!.kind = "transition"; },
      (s: ProjectSnapshot) => { s.timeline.storyElements[0]!.kind = "gap"; },
      (s: ProjectSnapshot) => { s.timeline.clips[0]!.attachedTo = "b"; },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.role = "audio"; },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.track = 1; },
      (s: ProjectSnapshot) => { s.timeline.clips[1]!.fadeIn = 1; },
      (s: ProjectSnapshot) => { s.timeline.clips[2]!.sourceStartTime = { value: "8009", timescale: "24000" }; delete s.timeline.clips[2]!.sourceStart; },
    ]) {
      const before = baseline();
      mutate(before);
      assert.throws(() => previewPrimaryStorylineEdit(before, edit));
    }
  }
});

test("assembly preserves repeated trimmed originals across placement, split, movement both ways and reverse Undo", () => {
  const placed = scenarios[0]!.after();
  const cut = observed(3, [
    clip("a", "one", 0, 4, 2), clip("new", "one", 4, 2, 12), clip("b", "two", 6, 2, 3),
    clip("right", "two", 8, 4, 5), clip("c", "one", 12, 2, 8),
  ], 14);
  const earlier = observed(4, [
    clip("right", "two", 0, 4, 5), clip("a", "one", 4, 4, 2), clip("new", "one", 8, 2, 12),
    clip("b", "two", 10, 2, 3), clip("c", "one", 12, 2, 8),
  ], 14);
  const later = observed(5, [
    clip("right", "two", 0, 4, 5), clip("new", "one", 4, 2, 12), clip("b", "two", 6, 2, 3),
    clip("c", "one", 8, 2, 8), clip("a", "one", 10, 4, 2),
  ], 14);
  const snapshots = [baseline(), placed, cut, earlier, later];
  const edits: PrimaryStorylineEdit[] = [
    placement, { ...split, at: point(8) },
    { kind: "reorder", occurrenceId: "right", destination: { kind: "start" } },
    { kind: "reorder", occurrenceId: "a", destination: { kind: "end" } },
  ];
  const plans = edits.map((edit, index) => {
    const before = snapshots[index]!;
    const plan = previewPrimaryStorylineEdit(before, edit);
    verifyPrimaryStorylineEdit(plan, before, snapshots[index + 1]!);
    return plan;
  });
  let current = later;
  for (let index = edits.length - 1; index >= 0; index--) {
    const before = snapshots[index]!;
    const restored = observed(current.revision.sequence + 1, before.timeline.clips, index ? 14 : 12);
    verifyPrimaryStorylineUndo(plans[index]!, before, current, restored);
    current = restored;
  }
  assert.deepEqual({ ...current, revision: baseline().revision }, baseline());
});

test("one original cannot carry contradictory digests across file URLs and media aliases", () => {
  for (const edit of [placement, split, reorder]) {
    for (const source of [" /media/one.mov", "/media/one.mov ", " media/one.mov"]) {
      const before = baseline();
      before.media[1]!.source = source;
      assert.throws(() => previewPrimaryStorylineEdit(before, edit), /malformed original source/);
    }
    for (const source of ["./media/one.mov", "media/./one.mov", "media//one.mov"]) {
      const before = baseline();
      before.media[0]!.source = "media/one.mov";
      before.media[1]!.source = source;
      assert.throws(() => previewPrimaryStorylineEdit(before, edit), /conflicting digests/);
      before.media[1]!.sourceDigest = before.media[0]!.sourceDigest!;
      assert.equal(previewPrimaryStorylineEdit(before, edit).authorization, "not-authorized");
    }
    // Opaque provider URIs are not filesystem paths. Distinct spelling stays distinct.
    const provider = baseline();
    provider.media[0]!.source = "fixture://media/one.mov";
    provider.media[1]!.source = "fixture:/media/one.mov";
    assert.equal(previewPrimaryStorylineEdit(provider, edit).authorization, "not-authorized");
    for (const source of ["file:///media/%00clip.mov", "file:///media/clip.mov?", "file:///media/clip.mov#"]) {
      const before = baseline();
      before.media[1]!.source = source;
      assert.throws(() => previewPrimaryStorylineEdit(before, edit), /unsupported original URL/);
    }
    for (const source of ["/media/one.mov", "file:///media/one.mov", "file:///media/%6Fne.mov"]) {
      const before = baseline();
      before.media[1]!.source = source;
      assert.throws(() => previewPrimaryStorylineEdit(before, edit), /conflicting digests/);
      before.media[1]!.sourceDigest = before.media[0]!.sourceDigest!;
      assert.equal(previewPrimaryStorylineEdit(before, edit).authorization, "not-authorized");
      before.media.push({ ...before.media[0]!, mediaId: "unused", sourceDigest: "c".repeat(64) });
      assert.throws(() => previewPrimaryStorylineEdit(before, edit), /conflicting digests/);
    }
  }
});
