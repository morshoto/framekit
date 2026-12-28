import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  FRAMEKIT_PROJECT_SCHEMA_VERSION,
  resolveScenes, bindScenes, decodeFramekitProject, timelineIrDigest, reconcileScenes,
  FramekitProjectStore,
  PROJECT_EDIT_COMMAND_SCHEMA_VERSION,
  ProjectTransactionService,
  type FramekitProjectDocument,
  type ProjectEditCommand,
  type TimelineIrEditOperation,
} from "@framekit/runtime";

function project(): FramekitProjectDocument {
  return {
    schemaVersion: FRAMEKIT_PROJECT_SCHEMA_VERSION,
    metadata: { createdAt: "2026-10-05T00:00:00.000Z", updatedAt: "2026-10-05T00:00:00.000Z" },
    timeline: {
      schemaVersion: 1,
      project: { id: "project-transactions", name: "Transactions" },
      sequence: {
        id: "sequence-transactions",
        name: "Master",
        durationTime: { value: "2", timescale: "1" },
        frameDuration: { value: "1", timescale: "30" },
        occurrences: [{
          id: "occurrence-1",
          name: "Original name",
          startTime: { value: "0", timescale: "1" },
          durationTime: { value: "2", timescale: "1" },
          track: 0,
          mediaId: "media-1",
        }],
        storyElements: [],
        markers: [],
        captions: [],
      },
      resources: [{
        id: "media-1",
        name: "Source",
        mediaKind: "video",
        metadata: {
          durationTime: { value: "10", timescale: "1" },
          streams: [{
            kind: "video",
            codec: "raw",
            width: 1920,
            height: 1080,
            frameRate: { value: "30", timescale: "1" },
          }],
        },
      }],
      revision: { id: "revision-0", sequence: 0, timestamp: "2026-10-05T00:00:00.000Z" },
    },
  };
}

function command(
  projectValue: FramekitProjectDocument,
  name: string,
  operations?: TimelineIrEditOperation[],
): ProjectEditCommand {
  return {
    schemaVersion: PROJECT_EDIT_COMMAND_SCHEMA_VERSION,
    target: { projectId: projectValue.timeline.project.id, sequenceId: projectValue.timeline.sequence.id },
    expectedRevision: projectValue.timeline.revision,
    operations: operations ?? [{ type: "rename-occurrence", occurrenceId: "occurrence-1", name }],
  };
}

async function createService() {
  const directory = await mkdtemp(join(tmpdir(), "framekit-project-transactions-"));
  const path = join(directory, "project.json");
  const store = new FramekitProjectStore(path);
  const initial = project();
  await store.create(initial);
  return { directory, path, store, initial, service: new ProjectTransactionService(store, { clock: () => "2026-10-05T00:01:00.000Z" }) };
}

test("preview returns an exact diff without mutating persisted canonical state", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    const preview = await service.preview(command(initial, "Preview name"));
    assert.deepEqual(preview.before.timeline, initial.timeline);
    assert.equal(preview.after.timeline.sequence.occurrences[0]?.name, "Preview name");
    assert.deepEqual(preview.changedOccurrenceIds, ["occurrence-1"]);
    assert.notEqual(preview.diff.beforeDigest, preview.diff.afterDigest);
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("execute advances the project revision once and sequential commands use the new revision", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    const first = await service.execute(command(initial, "First name"));
    assert.equal(first.after.timeline.revision.sequence, 1);
    assert.equal(first.after.timeline.sequence.occurrences[0]?.name, "First name");
    assert.equal(first.after.timeline.revision.timestamp, "2026-10-05T00:01:00.000Z");

    const second = await service.execute(command(first.after, "Second name"));
    assert.equal(second.after.timeline.revision.sequence, 2);
    assert.equal(second.after.timeline.sequence.occurrences[0]?.name, "Second name");
    assert.deepEqual((await store.load()).timeline.revision, second.after.timeline.revision);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stale revisions and invalid target identities fail before mutation", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    await assert.rejects(
      service.execute({ ...command(initial, "Stale"), expectedRevision: { ...initial.timeline.revision, sequence: 9 } }),
      (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "PROJECT_EDIT_STALE_REVISION",
    );
    await assert.rejects(
      service.execute({ ...command(initial, "Wrong target"), target: { ...command(initial, "Wrong target").target, projectId: "wrong-project" } }),
      (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "PROJECT_EDIT_TARGET_MISMATCH",
    );
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid operations fail before persistence and preserve the prior project", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    await assert.rejects(
      service.execute({ ...command(initial, "Invalid"), operations: [{ type: "rename-occurrence", occurrenceId: "missing", name: "Invalid" }] }),
      (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "PROJECT_EDIT_INVALID",
    );
    await assert.rejects(
      service.preview({ ...command(initial, "Unsupported"), operations: [{ type: "future-operation", occurrenceId: "occurrence-1" }] as unknown as ProjectEditCommand["operations"] }),
      (error: unknown) => error instanceof Error
        && (error as Error & { code?: string }).code === "PROJECT_EDIT_UNSUPPORTED"
        && /unsupported operation type/i.test(error.message),
    );
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("inserts and appends occurrences with exact timing and canonical ordering", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    const result = await service.execute(command(initial, "unused", [
      {
        type: "insert-occurrence",
        placement: "append",
        occurrence: {
          id: "occurrence-2",
          name: "Appended",
          startTime: { value: "999", timescale: "1" },
          durationTime: { value: "3", timescale: "2" },
          track: 0,
          mediaId: "media-1",
        },
      },
      {
        type: "insert-occurrence",
        occurrence: {
          id: "occurrence-0",
          name: "Earlier",
          startTime: { value: "1", timescale: "2" },
          durationTime: { value: "1", timescale: "2" },
          track: 0,
          mediaId: "media-1",
        },
      },
    ]));

    assert.deepEqual(result.after.timeline.sequence.occurrences.map(({ id, startTime }) => [id, startTime]), [
      ["occurrence-1", { value: "0", timescale: "1" }],
      ["occurrence-0", { value: "1", timescale: "2" }],
      ["occurrence-2", { value: "2", timescale: "1" }],
    ]);
    assert.deepEqual(result.after.timeline.sequence.durationTime, { value: "7", timescale: "2" });
    assert.deepEqual((await store.load()).timeline.sequence.occurrences, result.after.timeline.sequence.occurrences);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("trims source start and duration without losing exact rational timing", async () => {
  const { directory, initial, service } = await createService();
  try {
    const result = await service.execute(command(initial, "unused", [{
      type: "trim-occurrence",
      occurrenceId: "occurrence-1",
      sourceStartTime: { value: "1", timescale: "3" },
      durationTime: { value: "5", timescale: "6" },
    }]));
    const occurrence = result.after.timeline.sequence.occurrences[0]!;
    assert.deepEqual(occurrence.sourceStartTime, { value: "1", timescale: "3" });
    assert.deepEqual(occurrence.durationTime, { value: "5", timescale: "6" });
    assert.deepEqual(result.after.timeline.sequence.durationTime, { value: "5", timescale: "6" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("splits an occurrence without fabricating a provider binding for the new right side", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.occurrences[0]!.binding = { provider: "fixture", kind: "occurrence", identity: "provider-occurrence-1" };
    await store.save(initial);
    const result = await service.execute(command(initial, "unused", [{
      type: "split-occurrence",
      occurrenceId: "occurrence-1",
      splitOffsetTime: { value: "1", timescale: "2" },
      newOccurrenceId: "occurrence-1-right",
    }]));
    assert.deepEqual(result.after.timeline.sequence.occurrences, [
      {
        id: "occurrence-1",
        name: "Original name",
        startTime: { value: "0", timescale: "1" },
        durationTime: { value: "1", timescale: "2" },
        track: 0,
        mediaId: "media-1",
        binding: { provider: "fixture", kind: "occurrence", identity: "provider-occurrence-1" },
      },
      {
        id: "occurrence-1-right",
        name: "Original name",
        startTime: { value: "1", timescale: "2" },
        durationTime: { value: "3", timescale: "2" },
        sourceStartTime: { value: "1", timescale: "2" },
        track: 0,
        mediaId: "media-1",
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("previews and applies a fractional-frame split without changing another use of the source", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.frameDuration = { value: "1001", timescale: "24000" };
    initial.timeline.sequence.durationTime = { value: "5", timescale: "1" };
    const first = initial.timeline.sequence.occurrences[0]!;
    first.startTime = { value: "1001", timescale: "24000" };
    first.durationTime = { value: "1001", timescale: "3000" };
    first.sourceStartTime = { value: "1", timescale: "3" };
    const repeated = {
      id: "repeat", name: "Repeated source", track: 0, mediaId: "media-1",
      startTime: { value: "3", timescale: "1" }, durationTime: { value: "1", timescale: "1" },
      sourceStartTime: { value: "2", timescale: "1" },
    };
    initial.timeline.sequence.occurrences.push(repeated);
    await store.save(initial);
    const split = command(initial, "unused", [{
      type: "split-occurrence", occurrenceId: "occurrence-1",
      splitOffsetTime: { value: "1001", timescale: "12000" }, newOccurrenceId: "occurrence-1-right",
    }]);
    const preview = await service.preview(split);
    assert.deepEqual(await store.load(), initial);
    const [left, right, other] = preview.after.timeline.sequence.occurrences;
    assert.equal(left?.id, "occurrence-1");
    assert.equal(right?.id, "occurrence-1-right");
    assert.equal(left?.mediaId, "media-1");
    assert.equal(right?.mediaId, "media-1");
    assert.deepEqual(left?.sourceStartTime, { value: "1", timescale: "3" });
    assert.deepEqual(left?.durationTime, { value: "1001", timescale: "12000" });
    assert.deepEqual(right?.sourceStartTime, { value: "1667", timescale: "4000" });
    assert.deepEqual(right?.startTime, { value: "1001", timescale: "8000" });
    assert.deepEqual(right?.durationTime, { value: "1001", timescale: "4000" });
    assert.deepEqual(other, repeated);
    assert.deepEqual(preview.after.timeline.sequence.durationTime, initial.timeline.sequence.durationTime);
    const result = await service.execute(split);
    assert.deepEqual(result.after.timeline.sequence.occurrences, preview.after.timeline.sequence.occurrences);
    await assert.rejects(service.execute(split), (error: unknown) => error instanceof Error
      && (error as Error & { code?: string }).code === "PROJECT_EDIT_STALE_REVISION");
    assert.deepEqual(await store.load(), result.after);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("split preview uses an explicit nonzero fractional frame grid without rounding", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.frameDuration = { value: "1001", timescale: "24000" };
    initial.timeline.sequence.frameGridOrigin = { value: "1001", timescale: "48000" };
    const occurrence = initial.timeline.sequence.occurrences[0]!;
    occurrence.startTime = { value: "3003", timescale: "48000" };
    occurrence.durationTime = { value: "1001", timescale: "3000" };
    occurrence.sourceStartTime = { value: "1", timescale: "3" };
    await store.save(initial);
    const split = (offset: { value: string; timescale: string }) => command(initial, "unused", [{
      type: "split-occurrence", occurrenceId: "occurrence-1", splitOffsetTime: offset, newOccurrenceId: "right",
    }]);
    const invalid = split({ value: "1001", timescale: "48000" });
    await assert.rejects(service.preview(invalid), /frame.*align/i);
    await assert.rejects(service.execute(invalid), /frame.*align/i);
    assert.deepEqual(await store.load(), initial);
    const valid = split({ value: "1001", timescale: "12000" });
    const preview = await service.preview(valid);
    const result = await service.execute(valid);
    assert.deepEqual(result.after.timeline.sequence.occurrences, preview.after.timeline.sequence.occurrences);
    assert.deepEqual(result.after.timeline.sequence.occurrences[1]!.sourceStartTime, { value: "1667", timescale: "4000" });
    assert.deepEqual(result.after.timeline.sequence.frameGridOrigin, initial.timeline.sequence.frameGridOrigin);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects splitting clips with fades before changing the project", async () => {
  for (const fade of [{ fadeIn: 0.25 }, { fadeOut: 0.25 }]) {
    const { directory, store, initial, service } = await createService();
    try {
      Object.assign(initial.timeline.sequence.occurrences[0]!, fade);
      await store.save(initial);
      const split = command(initial, "unused", [{
        type: "split-occurrence",
        occurrenceId: "occurrence-1",
        splitOffsetTime: { value: "1", timescale: "2" },
        newOccurrenceId: "occurrence-1-right",
      }]);
      await assert.rejects(service.preview(split), /fade/i);
      await assert.rejects(service.execute(split), /fade/i);
      assert.deepEqual(await store.load(), initial);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("rejects a split when a connected occurrence cannot be safely remapped", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.occurrences.push({
      id: "connected", name: "Connected", track: 1, mediaId: "media-1",
      startTime: { value: "1", timescale: "1" }, durationTime: { value: "1", timescale: "2" },
      attachedTo: "occurrence-1",
    });
    await store.save(initial);
    const split = command(initial, "unused", [{
      type: "split-occurrence", occurrenceId: "occurrence-1",
      splitOffsetTime: { value: "1", timescale: "2" }, newOccurrenceId: "occurrence-1-right",
    }]);
    await assert.rejects(service.preview(split), /attach|connect/i);
    await assert.rejects(service.execute(split), /attach|connect/i);
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects splitting an occurrence referenced by a story element", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.storyElements.push({
      id: "story-1", kind: "clip", occurrenceId: "occurrence-1",
      startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" },
    });
    await store.save(initial);
    const split = command(initial, "unused", [{
      type: "split-occurrence", occurrenceId: "occurrence-1",
      splitOffsetTime: { value: "1", timescale: "2" }, newOccurrenceId: "occurrence-1-right",
    }]);
    await assert.rejects(service.preview(split), /story element/i);
    await assert.rejects(service.execute(split), /story element/i);
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects splitting an attached occurrence without remapping its parent", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    initial.timeline.sequence.occurrences.push({
      id: "parent", name: "Parent", track: 0, mediaId: "media-1",
      startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" },
    });
    initial.timeline.sequence.occurrences[0]!.attachedTo = "parent";
    initial.timeline.sequence.occurrences[0]!.track = 1;
    await store.save(initial);
    const split = command(initial, "unused", [{
      type: "split-occurrence", occurrenceId: "occurrence-1",
      splitOffsetTime: { value: "1", timescale: "2" }, newOccurrenceId: "occurrence-1-right",
    }]);
    await assert.rejects(service.preview(split), /attach/i);
    await assert.rejects(service.execute(split), /attach/i);
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("moves and removes occurrences while preserving deterministic order", async () => {
  const { directory, initial, service } = await createService();
  try {
    const result = await service.execute(command(initial, "unused", [
      {
        type: "insert-occurrence",
        occurrence: {
          id: "occurrence-2",
          name: "Second",
          startTime: { value: "3", timescale: "1" },
          durationTime: { value: "1", timescale: "1" },
          track: 0,
          mediaId: "media-1",
        },
      },
      {
        type: "move-occurrence",
        occurrenceId: "occurrence-2",
        startTime: { value: "1", timescale: "2" },
        track: 1,
      },
      { type: "remove-occurrence", occurrenceId: "occurrence-1" },
    ]));
    assert.deepEqual(result.after.timeline.sequence.occurrences.map(({ id, startTime, track }) => ({ id, startTime, track })), [
      { id: "occurrence-2", startTime: { value: "1", timescale: "2" }, track: 1 },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("recomputes duration before appending after trim or removal", async () => {
  const first = await createService();
  try {
    const result = await first.service.execute(command(first.initial, "unused", [
      { type: "trim-occurrence", occurrenceId: "occurrence-1", durationTime: { value: "1", timescale: "1" } },
      {
        type: "insert-occurrence",
        placement: "append",
        occurrence: {
          id: "occurrence-2",
          name: "Appended",
          startTime: { value: "99", timescale: "1" },
          durationTime: { value: "1", timescale: "2" },
          track: 0,
          mediaId: "media-1",
        },
      },
    ]));
    assert.deepEqual(result.after.timeline.sequence.occurrences[1]?.startTime, { value: "1", timescale: "1" });
    assert.deepEqual(result.after.timeline.sequence.durationTime, { value: "3", timescale: "2" });
  } finally {
    await rm(first.directory, { recursive: true, force: true });
  }

  const second = await createService();
  try {
    const result = await second.service.execute(command(second.initial, "unused", [
      { type: "remove-occurrence", occurrenceId: "occurrence-1" },
      {
        type: "insert-occurrence",
        placement: "append",
        occurrence: {
          id: "occurrence-2",
          name: "Appended",
          startTime: { value: "99", timescale: "1" },
          durationTime: { value: "1", timescale: "2" },
          track: 0,
          mediaId: "media-1",
        },
      },
    ]));
    assert.deepEqual(result.after.timeline.sequence.occurrences[0]?.startTime, { value: "0", timescale: "1" });
    assert.deepEqual(result.after.timeline.sequence.durationTime, { value: "1", timescale: "2" });
  } finally {
    await rm(second.directory, { recursive: true, force: true });
  }
});

test("rejects invalid structural ranges without persisting a revision", async () => {
  const { directory, store, initial, service } = await createService();
  try {
    await assert.rejects(
      service.execute(command(initial, "unused", [{
        type: "split-occurrence",
        occurrenceId: "occurrence-1",
        splitOffsetTime: { value: "2", timescale: "1" },
        newOccurrenceId: "invalid-right",
      }])),
      (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "PROJECT_EDIT_INVALID",
    );
    assert.deepEqual(await store.load(), initial);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("store stale errors are translated when a concurrent write wins after the guard", async () => {
  const { directory, path, initial } = await createService();
  try {
    class StaleOnSaveStore extends FramekitProjectStore {
      public override async save(next: FramekitProjectDocument, expectedRevision?: FramekitProjectDocument["timeline"]["revision"]) {
        const current = await super.load();
        const external = structuredClone(current);
        external.timeline.revision = { ...current.timeline.revision, id: "revision-external", sequence: current.timeline.revision.sequence + 1 };
        await super.save(external, current.timeline.revision);
        return super.save(next, expectedRevision);
      }
    }

    const raceStore = new StaleOnSaveStore(path);
    const service = new ProjectTransactionService(raceStore);
    await assert.rejects(service.execute(command(initial, "Race")), (error: unknown) => (
      error instanceof Error
      && (error as Error & { code?: string }).code === "PROJECT_EDIT_STALE_REVISION"
      && /stale/i.test(error.message)
    ));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


const time = (value: number, timescale = 1) => ({ value: String(value), timescale: String(timescale) });
function scene(occurrenceId: string, start = time(0), end = time(1, 4)) {
  return { sceneId: "shot-" + occurrenceId, occurrenceId, role: "extraction", origin: "explicit" as const,
    rationale: "Show the first drops", protected: false, evidence: [{ ref: "observation-1", start, end }] };
}

test("scene queries intersect exact half-open times, roles and repeated occurrences", () => {
  const p = project();
  assert.equal(resolveScenes(p, {}).status, "missing");
  const original = p.timeline.sequence.occurrences[0]!;
  p.timeline.sequence.occurrences = [
    { ...original, id: "C", track: 1 },
    { ...original, id: "B", startTime: time(8, 24), durationTime: time(1, 3) },
    { ...original, id: "A", durationTime: time(1, 3) },
  ];
  p.scenes = bindScenes(p.timeline, ["B","C","A"].map(id => scene(id)));
  const result = resolveScenes(p, { role: "extraction", at: time(1, 3) });
  assert.equal(result.status, "clarify");
  assert.deepEqual(result.matches.map(hit => hit.occurrenceId), ["C","B"]);
  assert.equal(resolveScenes(p, { occurrenceId: "A", at: time(1, 3) }).status, "missing");
  assert.equal(resolveScenes(p, { occurrenceId: "B", role: "extraction" }).status, "resolved");
  assert.throws(() => decodeFramekitProject({ ...p, scenes: { ...p.scenes, version: 2 } }));
  assert.throws(() => bindScenes(p.timeline, [scene("A", time(0), time(1))]));
  p.timeline.resources[0]!.source = "replacement";
  assert.equal(resolveScenes(p, {}).stale.length, 3);
});

test("conflicting roles and unknown observations cannot select a trim", () => {
  const p = project();
  const shot = scene("occurrence-1");
  p.scenes = bindScenes(p.timeline, [shot, { ...shot, sceneId: "other", role: "ending" }]);
  assert.equal(resolveScenes(p, { role: "extraction" }).status, "clarify");
  p.scenes = bindScenes(p.timeline, [{ ...shot, origin: "unknown", evidence: [] }]);
  assert.equal(resolveScenes(p, {}).status, "missing");
});

test("annotation commits preserve IR and split only follows supported lineage", async t => {
  const { directory, initial, service, path } = await createService();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const annotations = [scene("occurrence-1", time(1), time(2)),
    { ...scene("occurrence-1", time(1,2), time(3,2)), sceneId: "crossing" }];
  const saved = await service.execute({ ...command(initial, "", []), annotations });
  assert.equal(timelineIrDigest(saved.after.timeline), timelineIrDigest(initial.timeline));
  const reopened = await new FramekitProjectStore(path).load();
  assert.deepEqual(reopened, saved.after);
  const split = await service.execute(command(reopened, "", [{ type: "split-occurrence", occurrenceId: "occurrence-1",
    splitOffsetTime: time(1), newOccurrenceId: "right" }]));
  const result = resolveScenes(split.after, {});
  assert.deepEqual(result.matches.map(hit => hit.occurrenceId), ["right"]);
  assert.match(result.stale[0]!.reason, /evidence/);
  const moved = await service.execute(command(split.after, "", [{ type: "move-occurrence", occurrenceId: "right", startTime: time(3) }]));
  assert.deepEqual(resolveScenes(moved.after, {}).matches[0]!.start, time(3));
  const trimmed = await service.execute(command(moved.after, "", [{ type: "trim-occurrence", occurrenceId: "right", durationTime: time(1,2) }]));
  assert.equal(resolveScenes(trimmed.after, {}).stale.length, 2);
});

test("verified split can drop the provider occurrence binding without replacing media", () => {
  const p = project();
  const original = p.timeline.sequence.occurrences[0]!;
  original.binding = { kind: "occurrence", provider: "fixture", identity: "original" };
  p.scenes = bindScenes(p.timeline, [scene(original.id, time(1), time(2))]);
  const after = structuredClone(p.timeline);
  after.sequence.occurrences[0]!.durationTime = time(1);
  const right = { ...original, id: "right", startTime: time(1), sourceStartTime: time(1), durationTime: time(1) };
  delete right.binding;
  after.sequence.occurrences.push(right);
  const split = reconcileScenes(p, after, [{ type: "split-occurrence", occurrenceId: original.id,
    splitOffsetTime: time(1), newOccurrenceId: right.id }]);
  assert.equal(split.bindings[0]!.occurrenceId, "right");
  const replaced = reconcileScenes(p, p.timeline, [{ type: "remove-occurrence", occurrenceId: original.id },
    { type: "insert-occurrence", occurrence: original }]);
  assert.match(replaced.bindings[0]!.staleReason!, /removed/);
});

test("a disabled shot cannot support a narrative extension", () => {
  const p = project();
  p.timeline.sequence.occurrences[0]!.enabled = false;
  p.scenes = bindScenes(p.timeline, [scene("occurrence-1")]);
  assert.equal(resolveScenes(p, {}).status, "stale");
});
