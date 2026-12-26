import assert from "node:assert/strict";
import test from "node:test";
import {
  FixtureAudioAnalyzer,
  FixtureSpeechAnalyzer,
  FixtureVisualAnalyzer,
  InMemoryEditorAdapter,
} from "@framekit/testkit";
import { AgentVideoRuntime, type MediaContext } from "@framekit/runtime";

function phase2Fixture() {
  const media: MediaContext = {
    mediaId: "media-1",
    source: "interview.mov",
    sourceDigest: "sha256:interview",
    duration: 10,
    speech: { words: [{ text: "hello", start: 0, end: 1, confidence: 0.99 }] },
    audio: { integratedLufs: -18, truePeakDb: -3, silenceMs: 120 },
    visual: {
      scenes: [{ id: "scene-1", start: 0, end: 10, label: "interview", confidence: 0.97 }],
      subjects: [{ id: "subject-1", label: "person", confidence: 0.99, start: 0, end: 10 }],
      motion: { score: 0.2, label: "low" },
      keyframes: [{ time: 2, source: "interview.mov", labels: ["person"] }],
    },
  };
  return new InMemoryEditorAdapter({
    projectId: "project-2",
    projectName: "Phase 2 Fixture",
    timelineId: "timeline-2",
    timelineName: "Main Edit",
    clips: [{ id: "clip-1", mediaId: media.mediaId, name: "Interview", start: 0, duration: 10, track: 1 }],
    media: [media],
    assets: [
      {
        id: "asset-cross-dissolve",
        kind: "transition",
        name: "Cross Dissolve",
        vendor: "Fixture Effects",
        metadata: { durationFrames: 12 },
        compatibility: { timelineKinds: ["asset-clip"] },
      },
      {
        id: "asset-lower-third",
        kind: "title",
        name: "Lower Third",
        vendor: "Fixture Titles",
        metadata: { supportsRoles: ["dialogue"] },
      },
    ],
  });
}

test("Phase 2 returns incremental context changes without rereading the project", async () => {
  const adapter = phase2Fixture();
  const runtime = new AgentVideoRuntime(adapter);
  const before = await runtime.inspectProject();
  await runtime.edit({ type: "rename-clip", clipId: "clip-1", name: "Interview - Clean" });

  const originalReadProject = adapter.readProject.bind(adapter);
  adapter.readProject = async () => {
    throw new Error("FULL_SNAPSHOT_SHOULD_NOT_BE_USED");
  };
  const changes = await runtime.contextChangesSince(before.revision);
  adapter.readProject = originalReadProject;

  assert.equal(changes.timeline?.modified[0]?.after?.name, "Interview - Clean");
  assert.equal(changes.stateChanges.length, 0);
  assert.equal(changes.assetChanges.length, 0);
});

test("Phase 2 exposes visual analysis and combined media understanding", async () => {
  const runtime = new AgentVideoRuntime(phase2Fixture(), {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: new FixtureAudioAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  const visual = await runtime.analyzeVisual("media-1", { start: 1, end: 3 });
  assert.equal(visual.scenes[0]?.label, "interview");
  assert.equal(visual.keyframes[0]?.time, 2);

  const understanding = await runtime.understandMedia("media-1");
  assert.equal(understanding.speech?.words[0]?.text, "hello");
  assert.equal(understanding.audio?.integratedLufs, -18);
  assert.equal(understanding.visual?.subjects[0]?.label, "person");
  assert.equal(understanding.analysisRevision.id, "rev-0");

  const media = await runtime.inspectMedia("media-1");
  assert.equal(media.analysisRevision, "rev-0");
  assert.equal(media.visual?.scenes[0]?.id, "scene-1");
});

test("Phase 2 searches native assets by text, kind, and vendor", async () => {
  const runtime = new AgentVideoRuntime(phase2Fixture());
  const transitions = await runtime.listAssets({ kind: "transition" });
  assert.deepEqual(transitions.map((asset) => asset.name), ["Cross Dissolve"]);
  assert.deepEqual((await runtime.listAssets({ query: "lower" })).map((asset) => asset.id), ["asset-lower-third"]);
  assert.deepEqual((await runtime.listAssets({ vendor: "Fixture Titles" })).map((asset) => asset.name), ["Lower Third"]);
  assert.deepEqual(await runtime.listAssets({ query: "missing" }), []);
});

test("Phase 2 exposes a queryable agent context", async () => {
  const runtime = new AgentVideoRuntime(phase2Fixture(), {
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });
  const context = await runtime.inspectContext();
  assert.ok(context.project);
  assert.equal(context.revision.id, "rev-0");
  assert.equal(context.project.projectName, "Phase 2 Fixture");
  assert.equal(context.media[0]?.mediaId, "media-1");
  assert.equal(context.recentChanges.from.id, "rev-0");
  assert.equal(context.capabilities.analyzers.visualTrack, true);
});

test("context inspection exposes a source-bound cursor and compact scope envelope", async () => {
  const runtime = new AgentVideoRuntime(phase2Fixture());
  const context = await runtime.inspectContext();
  assert.ok(context.project);
  const compact = context as unknown as Record<string, unknown>;

  assert.deepEqual(compact.cursor, {
    revision: context.revision,
    target: {
      projectId: context.project.projectId,
      sequenceId: context.project.timeline.id,
    },
  });
  assert.deepEqual(compact.provenance, {
    source: "deterministic-fixture",
    provider: "fixture",
    evidenceTier: "deterministic",
    target: {
      projectId: context.project.projectId,
      sequenceId: context.project.timeline.id,
    },
  });
  assert.deepEqual(compact.changedScopes, []);
});

test("context changes return an ordered source-bound cursor and changed scope", async () => {
  const runtime = new AgentVideoRuntime(phase2Fixture());
  const before = await runtime.inspectContext();
  await runtime.edit({ type: "rename-clip", clipId: "clip-1", name: "Interview - Clean" });

  await assert.rejects(
    runtime.contextChangesSince({
      revision: before.cursor.revision,
      target: { projectId: "other-project", sequenceId: "other-sequence" },
    }),
    /TARGET_MISMATCH/,
  );
  const changes = await runtime.contextChangesSince(before.cursor.revision);

  assert.deepEqual(changes.cursor, {
    revision: changes.to,
    target: {
      projectId: "project-2",
      sequenceId: "timeline-2",
    },
  });
  assert.deepEqual(changes.provenance, [{
    source: "deterministic-fixture",
    provider: "fixture",
    evidenceTier: "deterministic",
    target: {
      projectId: "project-2",
      sequenceId: "timeline-2",
    },
  }]);
  assert.deepEqual(changes.changedScopes, ["timeline"]);
});

test("canonical timeline revision stays the context cursor across independent live metadata revisions", async () => {
  const adapter = phase2Fixture();
  const runtime = new AgentVideoRuntime(adapter);
  const before = await runtime.inspectContext();
  await runtime.edit({ type: "rename-clip", clipId: "clip-1", name: "Interview - Clean" });

  const readChanges = adapter.readChanges.bind(adapter);
  adapter.readChanges = async (since) => {
    const changes = await readChanges(since);
    const metadataRevision = { id: "rev-3", sequence: 3, timestamp: "2026-09-27T12:48:37Z" };
    return {
      ...changes,
      to: metadataRevision,
      stateChanges: [{
        kind: "playhead-changed",
        revision: metadataRevision,
        state: { revision: metadataRevision },
      }],
    };
  };

  const changes = await runtime.contextChangesSince(before.cursor.revision);

  assert.equal(changes.to.id, changes.timeline?.to.id);
  assert.equal(changes.cursor.revision.id, changes.timeline?.to.id);
  assert.equal(changes.stateChanges[0]?.revision.id, "rev-3");
});
