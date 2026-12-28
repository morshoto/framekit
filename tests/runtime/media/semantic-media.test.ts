import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCommandAnalyzers, FinalCutCanonicalNativeProvider, FinalCutSessionAdapter } from "@framekit/final-cut";
import {
  FixtureAudioAnalyzer,
  FixtureMetadataAnalyzer,
  FixtureSpeechAnalyzer,
  FixtureVisualAnalyzer,
  InMemoryEditorAdapter,
} from "@framekit/testkit";
import { AgentVideoRuntime, DIALOGUE_NORMALIZATION_DEFAULTS, InMemorySemanticMediaIndexStore, JsonSemanticMediaIndexStore, type MediaContext, type AudioAnalysis } from "@framekit/runtime";
import { planRoughCut } from "../../../packages/runtime/src/planning/rough-cut.js";
import { createMcpServer } from "../../../apps/mcp-server/src/server.js";

function textFrom(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const first = content[0] as { type?: string; text?: unknown } | undefined;
  assert.equal(first?.type, "text");
  assert.equal(typeof first?.text, "string");
  return first.text as string;
}

class MutableMediaAdapter extends InMemoryEditorAdapter {
  private mediaPatch: Partial<MediaContext> | undefined;

  public replaceMedia(patch: Partial<MediaContext>): void {
    this.mediaPatch = patch;
  }

  public override async readProject() {
    const snapshot = await super.readProject();
    if (!this.mediaPatch) return snapshot;
    return {
      ...snapshot,
      media: snapshot.media.map((media) => ({ ...media, ...this.mediaPatch })),
    };
  }
}

function semanticFixture() {
  const usableRange = {
    start: 1,
    end: 4,
    startTime: { value: "100", timescale: "100" },
    durationTime: { value: "300", timescale: "100" },
  };
  const media: MediaContext = {
    mediaId: "media-semantic-1",
    source: "/fixtures/interview.mov",
    sourceDigest: "sha256:interview",
    mediaKind: "video",
    duration: 12,
    metadata: {
      environments: [{ value: "studio", confidence: 0.91 }],
      timeOfDay: [{ value: "day", confidence: 0.88 }],
      moods: [{ value: "focused", confidence: 0.86 }],
      usableRanges: [usableRange],
    },
    visual: {
      scenes: [{ id: "scene-1", start: 1, end: 4, label: "interview", confidence: 0.95 }],
      subjects: [{ id: "subject-1", label: "person", confidence: 0.99, start: 1, end: 4 }],
      keyframes: [],
    },
    speech: {
      words: [{ text: "hello", start: 1, end: 2, confidence: 0.98 }],
    },
    audio: {
      integratedLufs: -18,
      truePeakDb: -1,
      silenceMs: 0,
    },
  };
  return {
    usableRange,
    adapter: new MutableMediaAdapter({
      projectId: "project-semantic",
      projectName: "Semantic Fixture",
      timelineId: "timeline-semantic",
      timelineName: "Main Edit",
      clips: [{ id: "clip-semantic-1", mediaId: media.mediaId, name: "Interview", start: 0, duration: 12, track: 1 }],
      media: [media],
    }),
  };
}

test("media understanding preserves source identity and analyzer provenance", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
  });

  const understanding = await runtime.understandMedia("media-semantic-1");
  const metadata = understanding.analysis.find((record) => record.capability === "metadata");

  assert.deepEqual(understanding.sourceIdentity, {
    mediaId: "media-semantic-1",
    source: "/fixtures/interview.mov",
    sourceDigest: "sha256:interview",
    mediaKind: "video",
    duration: 12,
  });
  assert.equal(metadata?.status, "analyzed");
  assert.equal(metadata?.provenance?.analyzer.provider, "fixture");
  assert.deepEqual(metadata?.provenance?.source, understanding.sourceIdentity);
  assert.deepEqual(metadata?.provenance?.ranges, [fixture.usableRange]);
});

test("project source recheck rejects analysis before index publication", async () => {
  const fixture = semanticFixture();
  const store = new InMemorySemanticMediaIndexStore();
  const runtime = new AgentVideoRuntime(fixture.adapter, { metadataAnalyzer: new FixtureMetadataAnalyzer(), semanticMediaIndexStore: store });
  const project = await fixture.adapter.readProject();
  const reject = async () => { throw new Error("MEDIA_CHANGED: source changed"); };
  await assert.rejects(runtime.understandMediaInProject("media-semantic-1", project, reject), /MEDIA_CHANGED/);
  assert.deepEqual(await store.list(), []);
  await runtime.understandMediaInProject("media-semantic-1", project);
  const prior = await store.list();
  await assert.rejects(runtime.understandMediaInProject("media-semantic-1", project, reject), /MEDIA_CHANGED/);
  assert.deepEqual(await store.list(), prior);
});

test("local speech and audio analysis return source-bound range evidence", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: {
      descriptor: { id: "local.audio", provider: "local", version: "1" },
      analyze: async () => ({
        integratedLufs: -18,
        truePeakDb: -1,
        silenceMs: 120,
      }),
    },
  });
  const range = { start: 2, end: 5 };

  const speech = await runtime.analyzeSpeech("media-semantic-1", range);
  const audio = await runtime.analyzeAudio("media-semantic-1", range);

  assert.deepEqual(speech.sourceIdentity, {
    mediaId: "media-semantic-1",
    source: "/fixtures/interview.mov",
    sourceDigest: "sha256:interview",
    mediaKind: "video",
    duration: 12,
  });
  assert.deepEqual(speech.requestedRange, range);
  assert.deepEqual(audio.sourceIdentity, speech.sourceIdentity);
  assert.deepEqual(audio.requestedRange, range);
  assert.deepEqual(audio.measuredRange, range);
  assert.deepEqual(audio.revision, speech.revision);
  assert.deepEqual(audio.provider, { id: "local.audio", provider: "local", version: "1" });
});

test("local audio analysis rejects a source identity mismatch", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: {
      analyze: async () => ({
        sourceIdentity: {
          mediaId: "media-semantic-1",
          source: "/fixtures/other.mov",
          sourceDigest: "sha256:other",
          mediaKind: "video" as const,
          duration: 12,
        },
        integratedLufs: -18,
        truePeakDb: -1,
        silenceMs: 120,
      }),
    },
  });

  await assert.rejects(
    runtime.analyzeAudio("media-semantic-1", { start: 2, end: 5 }),
    /TARGET_MISMATCH: audio analysis source identity does not match the requested media/,
  );
});

test("media understanding rejects stale audio revisions instead of caching them", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: {
      analyze: async ({ project }) => ({
        revision: { ...project.revision, timestamp: "2026-01-01T00:00:00.000Z" },
        integratedLufs: -18,
        truePeakDb: -1,
        silenceMs: 120,
      }),
    },
  });

  const understanding = await runtime.understandMedia("media-semantic-1");
  const audio = understanding.analysis.find((record) => record.capability === "audio");

  assert.equal(audio?.status, "unavailable");
  assert.match(audio?.reason ?? "", /ANALYSIS_STALE: audio analysis revision/);
  assert.equal(understanding.audio, undefined);
});

test("audio analysis rejects a requested range outside the source duration", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: new FixtureAudioAnalyzer(),
  });

  await assert.rejects(
    runtime.analyzeAudio("media-semantic-1", { start: 11, end: 15 }),
    /ANALYSIS_INVALID: requested audio range must be finite, positive, and inside the source duration/,
  );
});

test("audio requests reject contradictory rational ranges before provider dispatch", async (t) => {
  const cases = [
    { label: "contradictory start", startTime: { value: "2", timescale: "1" } },
    { label: "contradictory duration", durationTime: { value: "3", timescale: "1" } },
    { label: "invalid denominator", startTime: { value: "1", timescale: "0" } },
    { label: "negative start", startTime: { value: "-1", timescale: "1" } },
  ];
  for (const { label, ...coordinates } of cases) {
    await t.test(label, async () => {
      const fixture = semanticFixture();
      const before = await fixture.adapter.readProject();
      let calls = 0;
      const runtime = new AgentVideoRuntime(fixture.adapter, {
        audioAnalyzer: { analyze: async () => {
          calls++;
          return { integratedLufs: -18, truePeakDb: -1, silenceMs: 0 };
        } },
      });
      await assert.rejects(
        runtime.analyzeAudio("media-semantic-1", { start: 1, end: 3, ...coordinates }),
        /ANALYSIS_INVALID/,
      );
      assert.equal(calls, 0);
      assert.deepEqual(await fixture.adapter.readProject(), before);
    });
  }
  const fixture = semanticFixture();
  const range = {
    start: 1, end: 3,
    startTime: { value: "24000", timescale: "24000" },
    durationTime: { value: "48000", timescale: "24000" },
  };
  const runtime = new AgentVideoRuntime(fixture.adapter, { audioAnalyzer: new FixtureAudioAnalyzer() });
  const result = await runtime.analyzeAudio("media-semantic-1", range);
  assert.deepEqual(result.requestedRange, range);
  assert.deepEqual(result.measuredRange, range);
});

test("post-write audio reanalysis rejects stale revisions before verification", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: {
      analyze: async ({ project }, range) => ({
        revision: { ...project.revision, timestamp: "2026-01-01T00:00:00.000Z" },
        measuredRange: range,
        integratedLufs: -18,
        truePeakDb: -1,
        silenceMs: 120,
      }),
    },
  });

  await assert.rejects(
    runtime.edit(
      { type: "rename-clip", clipId: "clip-semantic-1", name: "Interview - Clean" },
      { assertions: [{ type: "audio-loudness", mediaId: "media-semantic-1", targetLufs: -18 }] },
    ),
    /ANALYSIS_FAILED: post-write verification analysis failed \(Error: ANALYSIS_STALE: audio analysis revision/,
  );

  const restored = await runtime.inspectProject();
  assert.equal(restored.timeline.clips[0]?.name, "Interview");
});

test("media understanding cache rejects changed source identities", async () => {
  for (const patch of [
    { sourceDigest: "sha256:replacement" },
    { sourceDigest: undefined },
    { mediaKind: "audio" as const },
    { duration: 13 },
  ]) {
    const fixture = semanticFixture();
    const runtime = new AgentVideoRuntime(fixture.adapter, {
      metadataAnalyzer: new FixtureMetadataAnalyzer(),
    });

    await runtime.understandMedia("media-semantic-1");
    fixture.adapter.replaceMedia(patch);

    const inspected = await runtime.inspectProject();
    assert.equal(inspected.media[0]?.semantic, undefined, JSON.stringify(patch));
    assert.equal(inspected.media[0]?.analysis, undefined, JSON.stringify(patch));
  }
});

test("media understanding cache invalidates after a timeline revision", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  const before = await runtime.inspectProject();
  const understanding = await runtime.understandMedia("media-semantic-1");
  assert.equal(understanding.analysisRevision.id, before.revision.id);

  const transaction = await runtime.edit(
    {
      type: "rename-clip",
      clipId: "clip-semantic-1",
      name: "Interview - Clean",
    },
    { assertions: [{ type: "visual-content", mediaId: "media-semantic-1", label: "person" }] },
  );
  assert.equal(transaction.after.revision.id, "rev-1");
  assert.equal(transaction.after.media[0]?.analysisRevision, transaction.after.revision.id);

  const inspected = await runtime.inspectProject();
  const media = inspected.media[0];
  assert.equal(inspected.revision.id, transaction.after.revision.id);
  assert.equal(media?.analysisRevision, undefined);
  assert.equal(media?.semantic, undefined);
  assert.equal(media?.analysis, undefined);
});

test("attached media understanding is isolated from returned snapshots", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: new FixtureAudioAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  await runtime.understandMedia("media-semantic-1");
  const inspected = await runtime.inspectProject();
  const media = inspected.media[0]!;
  media.metadata!.environments![0]!.value = "mutated";
  media.speech!.words[0]!.text = "mutated";
  media.audio!.integratedLufs = -1;
  media.visual!.scenes[0]!.label = "mutated";
  media.semantic!.environments[0]!.value = "mutated";
  media.analysis![0]!.status = "unavailable";

  const reread = await runtime.inspectProject();
  const rereadMedia = reread.media[0]!;
  assert.equal(rereadMedia.metadata!.environments![0]!.value, "studio");
  assert.equal(rereadMedia.speech!.words[0]!.text, "hello");
  assert.equal(rereadMedia.audio!.integratedLufs, -18);
  assert.equal(rereadMedia.visual!.scenes[0]!.label, "interview");
  assert.equal(rereadMedia.semantic!.environments[0]!.value, "studio");
  assert.equal(rereadMedia.analysis![0]!.status, "analyzed");
});

test("rough-cut confidence uses matching semantic annotations", async () => {
  const fixture = semanticFixture();
  fixture.adapter.replaceMedia({
    metadata: {
      subjects: [{ value: "person", confidence: 0.1 }],
      environments: [{ value: "studio", confidence: 0.99 }],
      usableRanges: [fixture.usableRange],
    },
  });
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
  });

  await runtime.understandMedia("media-semantic-1");
  const filtered = await runtime.planRoughCut({ subject: "person" });
  const unfiltered = await runtime.planRoughCut({});

  assert.equal(filtered.shots[0]!.confidence, 0.1);
  assert.equal(unfiltered.shots[0]!.confidence, 0.99);
});

test("media understanding preserves successful results when one analyzer cannot analyze", async () => {
  const fixture = semanticFixture();
  const project = await fixture.adapter.readProject();
  project.media[0]!.visual = {
    scenes: [{ id: "scene-1", start: 1, end: 4, label: "interview", confidence: 0.95 }],
    subjects: [{ id: "subject-1", label: "person", confidence: 0.99, start: 1, end: 4 }],
    keyframes: [],
  };
  project.media[0]!.audio = undefined;
  const adapter = new InMemoryEditorAdapter({
    projectId: project.projectId,
    projectName: project.projectName,
    timelineId: project.timeline.id,
    timelineName: project.timeline.name,
    clips: project.timeline.clips,
    media: project.media,
  });
  const runtime = new AgentVideoRuntime(adapter, {
    audioAnalyzer: new FixtureAudioAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  const understanding = await runtime.understandMedia("media-semantic-1");
  const audio = understanding.analysis.find((record) => record.capability === "audio");

  assert.equal(understanding.visual?.subjects[0]?.label, "person");
  assert.equal(audio?.status, "unavailable");
  assert.match(audio?.reason ?? "", /no audio fixture/);
});

test("semantic media index filters by meaning and usable source ranges", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  await runtime.understandMedia("media-semantic-1");
  const matches = await runtime.indexMedia({
    subject: "person",
    scene: "interview",
    environment: "studio",
    range: { start: 2, end: 3 },
  });

  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0]?.sourceIdentity, {
    mediaId: "media-semantic-1",
    source: "/fixtures/interview.mov",
    sourceDigest: "sha256:interview",
    mediaKind: "video",
    duration: 12,
  });
  assert.equal(matches[0]?.semantic.subjects[0]?.value, "person");
  assert.deepEqual(matches[0]?.semantic.usableRanges, [fixture.usableRange]);
  assert.equal((await runtime.indexMedia({ subject: "car" })).length, 0);
  assert.equal((await runtime.indexMedia({ range: { start: 5, end: 6 } })).length, 0);
});

test("rough-cut planning returns an explainable read-only shot plan", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  const before = await runtime.inspectProject();
  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ subject: "person", maxShots: 1 });
  const shot = plan.shots[0];

  assert.equal(plan.revision.id, before.revision.id);
  assert.equal(plan.shots.length, 1);
  assert.deepEqual(shot?.sourceIdentity, {
    mediaId: "media-semantic-1",
    source: "/fixtures/interview.mov",
    sourceDigest: "sha256:interview",
    mediaKind: "video",
    duration: 12,
  });
  assert.deepEqual(shot?.range, fixture.usableRange);
  assert.deepEqual(shot?.matchedProperties, ["subject:person"]);
  assert.match(shot?.rationale ?? "", /subject "person"/);
});

test("rough-cut planning matches individual terms across media", async () => {
  const labels = [
    { id: "media-river", source: "/fixtures/river.mov", transcript: "river hiker" },
    { id: "media-coast", source: "/fixtures/coast.mov", transcript: "cyclist coast lighthouse" },
    { id: "media-bay", source: "/fixtures/bay.mov", transcript: "sailboat bay" },
  ];
  const adapter = new InMemoryEditorAdapter({
    projectId: "project-multi-term-plan",
    projectName: "Multi-term Plan",
    timelineId: "timeline-multi-term-plan",
    timelineName: "Main Edit",
    clips: [],
    media: labels.map(({ id, source, transcript }) => ({
      mediaId: id,
      source,
      sourceDigest: `sha256:${id}`,
      mediaKind: "video",
      duration: 5,
      metadata: { usableRanges: [{ start: 0, end: 5 }] },
      speech: { words: [{ text: transcript, start: 0, end: 5, confidence: 1 }] },
    })),
  });
  const runtime = new AgentVideoRuntime(adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(), speechAnalyzer: new FixtureSpeechAnalyzer(),
  });
  for (const { id } of labels) await runtime.understandMedia(id);

  const plan = await runtime.planRoughCut({
    query: "river hiker cyclist coast lighthouse sailboat bay",
    maxShots: 3,
  });

  assert.equal(plan.shots.length, 3);
  assert.deepEqual(new Set(plan.shots.map(({ sourceIdentity }) => sourceIdentity.mediaId)), new Set(labels.map(({ id }) => id)));
});

test("rough-cut planning selects speech-first ranges and excludes silence", async () => {
  const fixture = semanticFixture();
  fixture.adapter.replaceMedia({
    metadata: { usableRanges: [] },
    speech: {
      words: [
        { text: "setup", start: 0.5, end: 1, confidence: 0.8 },
        { text: "highlight", start: 2, end: 2.5, confidence: 0.96 },
        { text: "moment", start: 2.6, end: 3.1, confidence: 0.94 },
      ],
      vadSegments: [
        { start: 0.5, end: 1, kind: "speech", confidence: 0.8 },
        { start: 1, end: 2, kind: "silence", confidence: 0.99 },
        { start: 2, end: 3.1, kind: "speech", confidence: 0.95 },
      ],
      silenceSegments: [{ start: 1, end: 2, kind: "silence" }],
    },
    audio: { integratedLufs: -18, truePeakDb: -1, silenceMs: 1000 },
  });
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: new FixtureAudioAnalyzer(),
  });

  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ query: "highlight", maxShots: 10 });
  assert.equal((await runtime.indexMedia({ query: "highlight", range: { start: 2.2, end: 2.8 } })).length, 1);
  assert.equal((await runtime.indexMedia({ query: "highlight", range: { start: 4, end: 5 } })).length, 0);

  assert.equal(plan.shots.length, 2);
  assert.deepEqual(plan.shots[0]?.range, { start: 2, end: 3.1 });
  assert.deepEqual(plan.shots[0]?.evidence, {
    kind: "speech",
    transcript: "highlight moment",
    wordCount: 2,
    averageWordConfidence: 0.95,
    vad: { kind: "speech", confidence: 0.95 },
    audio: { integratedLufs: -18, truePeakDb: -1, silenceMs: 1000 },
  });
  assert.match(plan.shots[0]?.rationale ?? "", /highlight moment/);
  assert.equal(plan.shots.some((shot) => shot.range.start === 1), false);
});

test("rough-cut planning excludes audio-only media from shots", async () => {
  const fixture = semanticFixture();
  fixture.adapter.replaceMedia({ mediaKind: "audio" });
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });

  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ subject: "person" });

  assert.deepEqual(plan.shots, []);
  assert.equal(plan.diagnostics?.cause, "unsupported_media");
  assert.deepEqual(plan.warnings, [
    "Excluded audio-only media from rough-cut shot candidates: media-semantic-1",
  ]);
});

test("MCP rough-cut planning reports excluded audio-only media", async () => {
  const fixture = semanticFixture();
  fixture.adapter.replaceMedia({ mediaKind: "audio" });
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });
  await runtime.understandMedia("media-semantic-1");

  const server = createMcpServer(runtime);
  const client = new Client({ name: "audio-rough-cut-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const plan = JSON.parse(textFrom(await client.callTool({
      name: "rough-cut.plan",
      arguments: { subject: "person" },
    })));

    assert.deepEqual(plan.shots, []);
    assert.equal(plan.diagnostics.cause, "unsupported_media");
    assert.deepEqual(plan.warnings, [
      "Excluded audio-only media from rough-cut shot candidates: media-semantic-1",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP exposes semantic indexing and rough-cut planning", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
  });
  await runtime.understandMedia("media-semantic-1");
  const server = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "semantic-media-test", version: "0.1.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const index = await client.callTool({
      name: "media.index",
      arguments: { subject: "person", range: { start: 2, end: 3 } },
    });
    assert.equal(JSON.parse(textFrom(index)).length, 1);
    const plan = await client.callTool({
      name: "rough-cut.plan",
      arguments: { subject: "person", maxShots: 1 },
    });
    assert.equal(JSON.parse(textFrom(plan)).shots[0].sourceIdentity.sourceDigest, "sha256:interview");
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP exposes source-range-bound timeline semantic context", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    visualAnalyzer: new FixtureVisualAnalyzer(),
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
    semanticMediaIndexStore: new InMemorySemanticMediaIndexStore(),
  });
  await runtime.understandMedia("media-semantic-1");
  const server = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "timeline-semantic-context-test", version: "0.1.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const context = JSON.parse(textFrom(await client.callTool({
      name: "timeline.semantic.inspect",
      arguments: { query: "hello" },
    })));

    assert.equal(context.occurrences.length, 1);
    assert.equal(context.occurrences[0].status, "available");
    assert.equal(context.occurrences[0].observations.some((observation: { text?: string }) => observation.text === "hello"), true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("metadata analyzer capability is machine-readable", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
  });

  const editor = await runtime.inspectEditor();

  assert.equal(editor.capabilities.analyzers.metadataDescribe, true);
});

test("unconfigured analysis returns unavailable statuses without descriptions", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter);

  const understanding = await runtime.understandMedia("media-semantic-1");

  assert.deepEqual(understanding.semantic.subjects, []);
  assert.deepEqual(
    understanding.analysis.map((record) => ({ capability: record.capability, status: record.status })),
    [
      { capability: "speech", status: "unavailable" },
      { capability: "audio", status: "unavailable" },
      { capability: "noise", status: "unavailable" },
      { capability: "visual", status: "unavailable" },
      { capability: "metadata", status: "unavailable" },
    ],
  );
  assert.match(understanding.analysis[0]?.reason ?? "", /not configured/);
});

test("command analyzer factory exposes independent metadata capability", () => {
  const analyzers = createCommandAnalyzers({ metadataCommand: "/usr/bin/metadata-analyzer" });

  assert.equal(analyzers.metadataAnalyzer?.descriptor?.provider, "command");
  assert.equal(analyzers.metadataAnalyzer?.descriptor?.id, "command.metadata");
});

test("semantic media index persists source-bound understanding and reuses matching analyzer cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-semantic-index-"));
  try {
    const storePath = join(directory, "index.json");
    const fixture = semanticFixture();
    const delegate = new FixtureSpeechAnalyzer();
    let calls = 0;
    const analyzer = {
      descriptor: delegate.descriptor,
      capabilities: delegate.capabilities,
      analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => {
        calls += 1;
        return delegate.analyze(...args);
      },
    };
    const first = new AgentVideoRuntime(fixture.adapter, {
      speechAnalyzer: analyzer,
      semanticMediaIndexStore: new JsonSemanticMediaIndexStore(storePath),
    });

    await first.understandMedia("media-semantic-1");
    assert.equal(calls, 1);

    const reopened = new AgentVideoRuntime(fixture.adapter, {
      speechAnalyzer: analyzer,
      semanticMediaIndexStore: new JsonSemanticMediaIndexStore(storePath),
    });
    await reopened.understandMedia("media-semantic-1");
    assert.equal(calls, 1);
    assert.equal((await reopened.indexMedia({ query: "hello" })).length, 1);

    fixture.adapter.replaceMedia({ sourceDigest: "sha256:replacement" });
    await reopened.understandMedia("media-semantic-1");
    assert.equal(calls, 2);
    const entries = await new JsonSemanticMediaIndexStore(storePath).list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.sourceIdentity.sourceDigest, "sha256:replacement");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cached and indexed speech reject contradictory original provenance", async (t) => {
  for (const field of ["source", "provider", "revision"] as const) {
    await t.test(field, async (caseT) => {
      const fixture = semanticFixture();
      const store = new InMemorySemanticMediaIndexStore();
      const delegate = new FixtureSpeechAnalyzer();
      let calls = 0;
      const analyzer = {
        descriptor: delegate.descriptor,
        capabilities: delegate.capabilities,
        analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => { calls++; return delegate.analyze(...args); },
      };
      const first = new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store });
      const evidence = await first.understandMedia("media-semantic-1");
      assert.ok(evidence.speech?.sourceIdentity && evidence.speech.provider && evidence.speech.revision);
      if (field === "source") evidence.speech.sourceIdentity.source = "/different.mov";
      if (field === "provider") evidence.speech.provider.version = "different";
      if (field === "revision") evidence.speech.revision.timestamp = new Date(1).toISOString();
      await store.save(evidence);
      const fresh = semanticFixture();
      const runtime = new AgentVideoRuntime(fresh.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store });
      await caseT.test("index rejects evidence", async () => {
        assert.equal((await runtime.indexMedia({ query: "hello" })).length, 0);
      });
      await caseT.test("understanding reruns analyzer", async () => {
        await runtime.understandMedia("media-semantic-1");
        assert.equal(calls, 2);
      });
    });
  }
});

test("semantic media index invalidates when analyzer provenance changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-semantic-index-"));
  try {
    const storePath = join(directory, "index.json");
    const fixture = semanticFixture();
    let calls = 0;
    const analyzer = (version: string) => ({
      descriptor: { id: "fixture.speech", provider: "fixture", version },
      capabilities: { transcription: true, vad: true },
      analyze: async () => {
        calls += 1;
        return {
          words: [{ text: "cached", start: 1, end: 2, confidence: 0.9 }],
          vadSegments: [{ start: 1, end: 2, kind: "speech" as const, confidence: 0.9 }],
        };
      },
    });
    const store = new JsonSemanticMediaIndexStore(storePath);
    await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer("1"), semanticMediaIndexStore: store })
      .understandMedia("media-semantic-1");
    await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer("2"), semanticMediaIndexStore: store })
      .understandMedia("media-semantic-1");

    assert.equal(calls, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("semantic cache requires content identity before reusing source analysis", async () => {
  const fixture = semanticFixture();
  fixture.adapter.replaceMedia({ sourceDigest: undefined });
  const delegate = new FixtureSpeechAnalyzer();
  let calls = 0;
  const analyzer = {
    descriptor: delegate.descriptor,
    analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => {
      calls += 1;
      return delegate.analyze(...args);
    },
  };
  const store = new InMemorySemanticMediaIndexStore();
  await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store })
    .understandMedia("media-semantic-1");
  await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store })
    .understandMedia("media-semantic-1");
  assert.equal(calls, 2, "a path and revision alone cannot prove unchanged content");
});

test("semantic cache cannot relabel partial source analysis as whole-source evidence", async () => {
  const fixture = semanticFixture();
  const delegate = new FixtureSpeechAnalyzer();
  let calls = 0;
  const analyzer = {
    descriptor: delegate.descriptor,
    analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => {
      calls += 1;
      return delegate.analyze(...args);
    },
  };
  const store = new InMemorySemanticMediaIndexStore();
  const first = await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store })
    .understandMedia("media-semantic-1");
  first.speech!.requestedRange = { start: 0, end: 6 };
  first.speech!.observedRange = { start: 0, end: 6 };
  await store.save(first);
  const result = await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store })
    .understandMedia("media-semantic-1");
  assert.equal(calls, 2);
  assert.deepEqual(result.speech?.requestedRange, { start: 0, end: 12 });
});

test("semantic cache does not preserve analysis from a removed provider", async () => {
  const fixture = semanticFixture();
  const store = new InMemorySemanticMediaIndexStore();
  await new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(), semanticMediaIndexStore: store,
  }).understandMedia("media-semantic-1");
  const result = await new AgentVideoRuntime(fixture.adapter, { semanticMediaIndexStore: store })
    .understandMedia("media-semantic-1");
  assert.equal(result.speech, undefined);
  assert.equal(result.analysis.find((status) => status.capability === "speech")?.status, "unavailable");
});

test("semantic cache reuses unchanged source evidence after a timeline-only revision", async () => {
  const fixture = semanticFixture();
  const delegate = new FixtureSpeechAnalyzer();
  let calls = 0;
  const analyzer = {
    descriptor: delegate.descriptor,
    analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => {
      calls += 1;
      return delegate.analyze(...args);
    },
  };
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: analyzer, semanticMediaIndexStore: new InMemorySemanticMediaIndexStore(),
  });
  const first = await runtime.understandMedia("media-semantic-1");
  await runtime.edit({ type: "rename-clip", clipId: "clip-semantic-1", name: "Renamed" }, { assertions: [] });
  const second = await runtime.understandMedia("media-semantic-1");
  assert.equal(calls, 1, "a timeline-only edit must not discard verified source evidence");
  assert.notEqual(second.analysisRevision.id, first.analysisRevision.id);
  assert.deepEqual(second.speech?.revision, (await runtime.inspectProject()).revision);
  assert.deepEqual(second.sourceIdentity, first.sourceIdentity);
});

for (const changedField of ["model", "configurationDigest"] as const) {
  test(`semantic cache invalidates when provider ${changedField} changes`, async () => {
    const fixture = semanticFixture();
    const store = new InMemorySemanticMediaIndexStore();
    let calls = 0;
    const analyzer = (value: string) => ({
      descriptor: { id: "configured.speech", provider: "local", version: "1", [changedField]: value },
      analyze: async () => {
        calls += 1;
        return { words: [{ text: "configured", start: 1, end: 2, confidence: 0.9 }] };
      },
    });
    await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer("first"), semanticMediaIndexStore: store })
      .understandMedia("media-semantic-1");
    await new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer("second"), semanticMediaIndexStore: store })
      .understandMedia("media-semantic-1");
    assert.equal(calls, 2);
  });
}

test("source audio analysis cannot authorize an occurrence gain edit", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: {
      analyze: async () => ({ integratedLufs: -20, truePeakDb: -6, silenceMs: 0, dialoguePresent: true }),
    },
  });
  const before = await runtime.inspectProject();
  const preview = await runtime.previewDialogueNormalization({
    ...DIALOGUE_NORMALIZATION_DEFAULTS,
    mediaId: "media-semantic-1", occurrenceId: "clip-semantic-1", baseRevision: before.revision,
  });
  assert.equal(preview.measurement.signalScope, "source");
  assert.equal(preview.measurement.valid, false);
  assert.equal(preview.measurement.invalidReason, "OCCURRENCE_SIGNAL_UNAVAILABLE");
  assert.equal(preview.plan.decision, "SKIP");
  assert.deepEqual(preview.operations, []);
  assert.deepEqual(await runtime.inspectProject(), before);
});

test("source audio results explicitly identify the measured signal", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, { audioAnalyzer: new FixtureAudioAnalyzer() });
  const result = await runtime.analyzeAudio("media-semantic-1", { start: 1, end: 3 });
  assert.equal(result.signalScope, "source");
});

test("audio measurements reject a different occurrence before previewing edits", async () => {
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: {
      analyze: async () => ({
        signalScope: "occurrence" as const, occurrenceId: "wrong-occurrence",
        integratedLufs: -20, truePeakDb: -6, silenceMs: 0, dialoguePresent: true,
      }),
    },
  });
  const before = await runtime.inspectProject();
  await assert.rejects(runtime.previewDialogueNormalization({
    ...DIALOGUE_NORMALIZATION_DEFAULTS,
    mediaId: "media-semantic-1", occurrenceId: "clip-semantic-1", baseRevision: before.revision,
  }), /TARGET_MISMATCH: audio occurrence/);
  assert.deepEqual(await runtime.inspectProject(), before);
});

test("semantic cache cannot rebind occurrence loudness as reusable source analysis", async () => {
  const fixture = semanticFixture();
  const store = new InMemorySemanticMediaIndexStore();
  let calls = 0;
  const analyzer = {
    descriptor: { id: "fixture.audio", provider: "fixture", version: "1" },
    analyze: async () => {
      calls += 1;
      return { integratedLufs: -20, truePeakDb: -6, silenceMs: 0 };
    },
  };
  const runtime = () => new AgentVideoRuntime(fixture.adapter, { audioAnalyzer: analyzer, semanticMediaIndexStore: store });
  const first = await runtime().understandMedia("media-semantic-1");
  first.audio!.signalScope = "occurrence";
  first.audio!.occurrenceId = "old-occurrence";
  await store.save(first);
  const result = await runtime().understandMedia("media-semantic-1");
  assert.equal(calls, 2);
  assert.equal(result.audio?.signalScope, "source");
  assert.equal(result.audio?.occurrenceId, undefined);
});

test("cached audio payloads cannot bypass analysis validation", async (t) => {
  const cases = [
    ["nonfinite measurement", { integratedLufs: NaN }],
    ["provider-rejected measurement", { valid: false, invalidReason: "signal was not measured" }],
    ["different media identity", { mediaId: "other-media" }],
    ["different source identity", { sourceIdentity: {
      mediaId: "media-semantic-1", source: "/fixtures/other.mov", sourceDigest: "other-source", mediaKind: "video", duration: 12,
    } }],
    ["different provider identity", { provider: { id: "other.audio", provider: "fixture", version: "99" } }],
    ["different revision identity", { revision: { id: "foreign", sequence: 9, timestamp: "1970-01-01T00:00:00.000Z" } }],
    ["invalid source clock", { sourceTimebase: { value: "1", timescale: "0" } }],
    ["invalid signal format", { signalFormat: { sampleRate: 48000, channels: 0 } }],
    ["contradictory range", { measuredRange: {
      start: 0, end: 12, durationTime: { value: "20", timescale: "1" },
    } }],
  ] as const;
  for (const [label, patch] of cases) {
    for (const entrypoint of ["understanding", "index", "timeline context"]) {
      await t.test(label + " / " + entrypoint, async () => {
        const fixture = semanticFixture();
        const store = new InMemorySemanticMediaIndexStore();
        let calls = 0;
        const analyzer = {
          descriptor: { id: "fixture.cache-audio", provider: "fixture", version: "1" },
          analyze: async () => {
            calls += 1;
            return { integratedLufs: -18, truePeakDb: -1, silenceMs: 0 };
          },
        };
        const createRuntime = () => new AgentVideoRuntime(fixture.adapter, {
          audioAnalyzer: analyzer, semanticMediaIndexStore: store,
        });
        const original = await createRuntime().understandMedia("media-semantic-1");
        original.audio = { ...original.audio!, ...patch };
        await store.save(original);
        const before = await fixture.adapter.readProject();
        const runtime = createRuntime();
        if (entrypoint === "understanding") {
          const result = await runtime.understandMedia("media-semantic-1");
          assert.equal(calls, 2, "incompatible cached audio must be analyzed again");
          assert.equal(result.audio?.integratedLufs, -18);
          assert.notEqual(result.audio?.valid, false);
        } else if (entrypoint === "index") {
          const entries = await runtime.indexMedia();
          assert.equal(entries.some((entry) => entry.audio !== undefined), false);
          assert.equal(entries.some((entry) => entry.semantic.audio?.present), false);
        } else {
          const context = await runtime.inspectTimelineSemanticContext({ occurrenceIds: ["clip-semantic-1"] });
          assert.equal(context.occurrences[0]?.status, "unavailable");
          assert.deepEqual(context.occurrences[0]?.observations, []);
        }
        assert.deepEqual(await fixture.adapter.readProject(), before);
      });
    }
  }
});

test("cached speech payloads cannot bypass analysis validation", async (t) => {
  const cases = [
    ["nonfinite word", { words: [{ text: "hello", start: NaN, end: 2, confidence: 1 }] }],
    ["word outside coverage", { words: [{ text: "hello", start: 11, end: 13, confidence: 1 }] }],
    ["invalid source clock", { sourceTimebase: { value: "1", timescale: "0" } }],
    ["invalid VAD", { vadSegments: [{ start: 4, end: 3, kind: "speech", confidence: 1 }] }],
  ] as const;
  for (const [label, patch] of cases) {
    for (const entrypoint of ["understanding", "index", "timeline"] as const) {
      await t.test(`${label} / ${entrypoint}`, async () => {
        const fixture = semanticFixture();
        const store = new InMemorySemanticMediaIndexStore();
        const delegate = new FixtureSpeechAnalyzer();
        let calls = 0;
        const analyzer = { descriptor: delegate.descriptor, capabilities: delegate.capabilities,
          analyze: async (...args: Parameters<FixtureSpeechAnalyzer["analyze"]>) => { calls++; return delegate.analyze(...args); } };
        const createRuntime = () => new AgentVideoRuntime(fixture.adapter, { speechAnalyzer: analyzer, semanticMediaIndexStore: store });
        const original = await createRuntime().understandMedia("media-semantic-1");
        Object.assign(original.speech!, patch);
        await store.save(original);
        const runtime = createRuntime();
        if (entrypoint === "understanding") {
          const result = await runtime.understandMedia("media-semantic-1");
          assert.equal(calls, 2);
          assert.equal(result.speech?.words[0]?.text, "hello");
        } else if (entrypoint === "index") {
          assert.equal((await runtime.indexMedia({ query: "hello" })).length, 0);
        } else {
          const result = await runtime.inspectTimelineSemanticContext({ occurrenceIds: ["clip-semantic-1"] });
          assert.equal(result.occurrences[0]?.status, "unavailable");
          assert.deepEqual(result.occurrences[0]?.observations, []);
        }
      });
    }
  }
});

test("production MCP rejects malformed audio while transcription stays available", async (t) => {
  const fixture = semanticFixture();
  const base = { integratedLufs: -18, truePeakDb: -1, silenceMs: 0 };
  let output: unknown = base;
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: { analyze: async () => output as AudioAnalysis },
  });
  const server = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "audio-validation-regression", version: "1" });
  const before = await fixture.adapter.readProject();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const cases: Array<[string, unknown]> = [
      ["infinite loudness", { ...base, integratedLufs: Infinity }],
      ["nonfinite peak", { ...base, truePeakDb: -Infinity }],
      ["negative silence", { ...base, silenceMs: -1 }],
      ["nonfinite duration", { ...base, analyzedDurationSeconds: NaN }],
      ["fractional sample count", { ...base, audibleSamples: 1.5 }],
      ["invalid source clock", { ...base, sourceTimebase: { value: "1", timescale: "0" } }],
      ["nonpositive source clock", { ...base, sourceTimebase: { value: "0", timescale: "48000" } }],
      ["contradictory measured start", { ...base, measuredRange: {
        start: 2, end: 5, startTime: { value: "200", timescale: "1" },
      } }],
      ["contradictory measured duration", { ...base, measuredRange: {
        start: 2, end: 5, durationTime: { value: "4", timescale: "1" },
      } }],
      ["zero channels", { ...base, signalFormat: { sampleRate: 48000, channels: 0 } }],
      ["nonfinite sample rate", { ...base, signalFormat: { sampleRate: Infinity, channels: 2 } }],
      ["malformed channel layout", { ...base, signalFormat: { sampleRate: 48000, channels: 2, channelLayout: "" } }],
      ["invalid validity flag", { ...base, valid: "false" }],
      ["invalid dialogue flag", { ...base, dialoguePresent: "yes" }],
      ["invalid diagnostic type", { ...base, invalidReason: 12 }],
      ["null response", null],
      ["array response", []],
      ["missing loudness", { truePeakDb: -1, silenceMs: 0 }],
    ];
    for (const [label, value] of cases) {
      await t.test(label, async () => {
        output = value;
        const result = await client.callTool({
          name: "audio.analyze", arguments: { mediaId: "media-semantic-1", range: { start: 2, end: 5 } },
        });
        assert.equal(result.isError, true, label);
        assert.match(textFrom(result), /ANALYSIS_INVALID/);
        const understanding = JSON.parse(textFrom(await client.callTool({
          name: "media.understand", arguments: { mediaId: "media-semantic-1" },
        })));
        assert.equal(understanding.audio, undefined);
        assert.equal(understanding.analysis.find((status: { capability: string }) => status.capability === "audio")?.status, "unavailable");
        assert.match(understanding.analysis.find((status: { capability: string }) => status.capability === "audio")?.reason ?? "", /ANALYSIS_INVALID/);
        assert.equal(understanding.speech.capability, "transcription-only");
        assert.equal(understanding.speech.vadSegments, undefined);
        assert.equal(understanding.analysis.find((status: { capability: string }) => status.capability === "speech")?.status, "analyzed");
        assert.deepEqual(await fixture.adapter.readProject(), before);
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("media understanding does not publish provider-rejected audio as analyzed evidence", async () => {
  for (const changed of [false, true]) {
    const runtime = new AgentVideoRuntime(semanticFixture().adapter, {
      audioAnalyzer: { async analyze() {
        if (changed) throw new Error("ANALYZER_SOURCE_CHANGED: private-path");
        return { integratedLufs: -18, truePeakDb: -1, silenceMs: 0, valid: false,
          invalidReason: "ANALYZER_SOURCE_CHANGED: private-rejection" };
      } },
    });
    const result = await runtime.understandMedia("media-semantic-1");
    const plan = await runtime.planRoughCut({});
    const outcome = changed ? "stale" : "invalid_output";
    assert.equal(result.analysis.find(record => record.capability === "audio")?.outcome, outcome);
    assert.equal(plan.diagnostics?.readiness.audio, outcome);
    assert.equal(plan.diagnostics?.cause, changed ? "stale_evidence" : "no_ranges");
    assert.doesNotMatch(JSON.stringify([result, plan.diagnostics]), /private-rejection|private-path/);
  }
  const fixture = semanticFixture();
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    speechAnalyzer: new FixtureSpeechAnalyzer(),
    audioAnalyzer: { analyze: async () => ({
      integratedLufs: -18, truePeakDb: -1, silenceMs: 0,
      valid: false, invalidReason: "provider could not measure the requested signal",
    }) },
  });
  const result = await runtime.understandMedia("media-semantic-1");
  assert.equal(result.audio, undefined);
  const audio = result.analysis.find((entry) => entry.capability === "audio");
  assert.equal(audio?.status, "unavailable");
  assert.match(audio?.reason ?? "", /provider could not measure/);
  assert.equal(result.analysis.find((entry) => entry.capability === "speech")?.status, "analyzed");
});

test("audio occurrence measurement retains declared source clock and signal format", async () => {
  const fixture = semanticFixture();
  const format = { sampleRate: 48000, channels: 2, channelLayout: "stereo" };
  const clock = { value: "1", timescale: "48000" };
  const runtime = new AgentVideoRuntime(fixture.adapter, {
    audioAnalyzer: { analyze: async ({ occurrenceId }) => ({
      signalScope: "occurrence" as const, occurrenceId,
      integratedLufs: -20, truePeakDb: -6, silenceMs: 0, dialoguePresent: true,
      signalFormat: format, sourceTimebase: clock,
    }) },
  });
  const before = await runtime.inspectProject();
  const preview = await runtime.previewDialogueNormalization({
    ...DIALOGUE_NORMALIZATION_DEFAULTS,
    mediaId: "media-semantic-1", occurrenceId: "clip-semantic-1", baseRevision: before.revision,
  });
  assert.deepEqual(preview.measurement.signalFormat, format);
  assert.deepEqual(preview.measurement.sourceTimebase, clock);
  assert.equal(preview.plan.decision, "APPLY");
  format.channels = 9;
  clock.timescale = "1";
  assert.equal(preview.measurement.signalFormat?.channels, 2);
  assert.equal(preview.measurement.sourceTimebase?.timescale, "48000");
  assert.deepEqual(await fixture.adapter.readProject(), before);
});

test("editor analysis rejects drift before returning or caching provider evidence", async () => {
  for (const action of ["speech", "audio", "understand"] as const) {
    for (const drift of ["project", "sequence", "revision", "digest", "trim"] as const) {
      const { adapter } = semanticFixture();
      const read = adapter.readProject.bind(adapter);
      let changed = false;
      adapter.readProject = async () => {
        const current = await read();
        if (changed) {
          if (drift === "project") current.projectId = "other";
          if (drift === "sequence") current.timeline.id = "other";
          if (drift === "revision") current.revision.sequence++;
          if (drift === "digest") current.media[0]!.sourceDigest = "sha256:replacement";
          if (drift === "trim") current.timeline.clips[0]!.sourceStart = 1;
        }
        return current;
      };
      const store = new InMemorySemanticMediaIndexStore();
      const runtime = new AgentVideoRuntime(adapter, {
        speechAnalyzer: { analyze: async () => { changed = true; return { words: [] }; } },
        audioAnalyzer: { analyze: async () => { changed = true; return { integratedLufs: -20, truePeakDb: -1, silenceMs: 0 }; } },
        semanticMediaIndexStore: store,
      });
      const id = "media-semantic-1";
      await assert.rejects(action === "speech" ? runtime.analyzeSpeech(id)
        : action === "audio" ? runtime.analyzeAudio(id) : runtime.understandMedia(id), /STALE_CONTEXT/, action + " " + drift);
      assert.deepEqual(await store.list(), []);
    }
  }
});

test("ambiguous or unresolved editor sources never reach an analyzer", async () => {
  for (const kind of ["duplicate", "missing"] as const) {
    const { adapter } = semanticFixture();
    const read = adapter.readProject.bind(adapter);
    adapter.readProject = async () => {
      const snapshot = await read();
      if (kind === "duplicate") snapshot.media.push({ ...snapshot.media[0]!, source: "/other/interview.mov" });
      else snapshot.media[0]!.source = " ";
      return snapshot;
    };
    let calls = 0;
    const runtime = new AgentVideoRuntime(adapter, {
      speechAnalyzer: { analyze: async () => { calls++; return { words: [] }; } },
    });
    await assert.rejects(runtime.analyzeSpeech("media-semantic-1"), /CAPABILITY_UNAVAILABLE/);
    assert.equal(calls, 0);
  }
});

test("MCP rejects unbound native sources before inspection while named snapshots stay independent", async () => {
  let probes = 0;
  const unexpected = async (): Promise<never> => { probes++; throw new Error("unexpected editor interaction"); };
  const provider = new FinalCutCanonicalNativeProvider({
    live: {
      getIdentity: async () => ({ name: "Mock", version: "1", backend: "fixture" }),
      readLiveState: unexpected, liveChangesSince: unexpected,
    },
    native: { renameSelectedClip: unexpected, undo: unexpected },
    readSnapshot: unexpected, resolveTarget: unexpected,
  });
  const runtime = new AgentVideoRuntime(new FinalCutSessionAdapter({ live: provider }), {
    speechAnalyzer: new FixtureSpeechAnalyzer(), audioAnalyzer: new FixtureAudioAnalyzer(),
  });
  const server = createMcpServer(runtime);
  const client = new Client({ name: "source-analysis-qa", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(left), server.connect(right)]);
    for (const name of ["speech.analyze", "audio.analyze", "media.understand"]) {
      const response = await client.callTool({ name, arguments: { mediaId: "media-semantic-1" } });
      assert.equal(response.isError, true);
      assert.match(textFrom(response), /CAPABILITY_UNAVAILABLE.*original source identity/);
    }
    const project = await semanticFixture().adapter.readProject();
    assert.equal((await runtime.analyzeAudioInProject("media-semantic-1", project)).signalScope, "source");
    assert.equal((await runtime.analyzeSpeechInProject("media-semantic-1", project)).words[0]?.text, "hello");
    assert.equal(probes, 0);
    const { capabilities } = await runtime.inspectEditor({ probeCanonicalSnapshot: false });
    for (const key of ["speechTranscribe", "speechVad", "audioLoudness"] as const) {
      assert.equal(capabilities.analyzers[key], false);
      assert.equal(capabilities.families.analyzers[key].available, false);
      assert.match(capabilities.families.analyzers[key].unavailableReason ?? "", /original source identity/);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("empty plan diagnostics separate missing context, stale evidence, filters and ranges", async () => {
  const { adapter } = semanticFixture();
  const snapshot = await adapter.readProject();
  const runtime = new AgentVideoRuntime(adapter, { metadataAnalyzer: new FixtureMetadataAnalyzer() });
  const empty = await runtime.planRoughCutInProject({}, { ...snapshot, media: [] });
  assert.equal(empty.diagnostics?.cause, "wrong_context");
  const initial = await runtime.planRoughCut({});
  assert.equal(initial.diagnostics?.nextAction, "analyze_source");
  assert.deepEqual(initial.diagnostics?.counts, { input: 1, indexed: 0, filtered: 0, candidates: 0 });
  await runtime.understandMedia("media-semantic-1");
  const filtered = await runtime.planRoughCut({ subject: "private-query" });
  assert.equal(filtered.diagnostics?.cause, "no_query_matches");
  assert.deepEqual(filtered.diagnostics?.counts, { input: 1, indexed: 1, filtered: 1, candidates: 0 });
  assert.doesNotMatch(JSON.stringify(filtered.diagnostics), /private-query|interview|fixtures/);
  assert.equal((await runtime.planRoughCut({})).shots.length, 1);
  const stale = new AgentVideoRuntime(adapter, {
    metadataAnalyzer: { descriptor: { id: "changed", provider: "test" }, analyze: async () => ({}) },
  });
  assert.equal((await stale.planRoughCutInProject({}, await runtime.inspectProject())).diagnostics?.cause, "stale_evidence");
});

test("MCP explains five unavailable analyzers without leaking media or requiring audio", async () => {
  const runtime = new AgentVideoRuntime(semanticFixture().adapter);
  await runtime.understandMedia("media-semantic-1");
  const server = createMcpServer(runtime);
  const client = new Client({ name: "empty-plan", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const plan = JSON.parse(textFrom(await client.callTool({ name: "rough-cut.plan", arguments: {} })));
    assert.deepEqual(plan.shots, []);
    assert.equal(plan.diagnostics.cause, "no_ranges");
    assert.equal(plan.diagnostics.nextAction, "configure_provider");
    assert.deepEqual(plan.diagnostics.missingEvidence, ["usable_ranges"]);
    assert.deepEqual(plan.diagnostics.requirements.silentVisual, ["visual"]);
    assert.deepEqual(plan.diagnostics.readiness, {
      visual: "unconfigured", metadata: "unconfigured", speech: "unconfigured",
      audio: "unconfigured", noise: "implementation_unavailable",
    });
    assert.doesNotMatch(JSON.stringify(plan.diagnostics), /fixtures|interview|media-semantic/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("analysis outcomes isolate provider errors, empty evidence and partial coverage", async () => {
  for (const invalid of [
    { scenes: [null] }, { scenes: [{ id: "private-scene", start: 5, end: 2 }] },
    { subjects: [{}] }, { keyframes: [{ time: -1, source: "private-frame" }] },
    { motion: { score: "private-score" } },
  ]) {
    const store = new InMemorySemanticMediaIndexStore();
    const runtime = new AgentVideoRuntime(semanticFixture().adapter, {
      semanticMediaIndexStore: store,
      visualAnalyzer: { analyze: async () => ({ scenes: [], subjects: [], keyframes: [], ...invalid } as never) },
      metadataAnalyzer: { analyze: async () => [] as never },
    });
    const result = await runtime.understandMedia("media-semantic-1");
    for (const capability of ["visual", "metadata"]) {
      assert.equal(result.analysis.find(r => r.capability === capability)?.outcome, "invalid_output");
    }
    assert.equal(result.visual, undefined);
    assert.equal(result.metadata, undefined);
    assert.doesNotMatch(JSON.stringify([result, await store.list()]), /private-/);
    const plan = await runtime.planRoughCut({});
    assert.deepEqual(plan.shots, []);
    assert.equal(plan.diagnostics?.nextAction, "repair_provider");
  }
  for (const [message, expected] of [
    ["ANALYZER_TIMEOUT", "timeout"], ["ANALYZER_INVALID_OUTPUT", "invalid_output"],
    ["spawn ENOENT", "dependency_missing"], ["NO_AUDIO_STREAM", "no_relevant_stream"],
    ["ANALYZER_INVALID_OUTPUT: invalid JSON containing ENOENT", "invalid_output"],
    ["unexpected", "failed"],
  ]) {
    const runtime = new AgentVideoRuntime(semanticFixture().adapter, {
      audioAnalyzer: { analyze: async () => { throw new Error(message + ": /private/token --secret"); } },
      visualAnalyzer: { analyze: async () => ({ scenes: [], subjects: [], keyframes: [] }) },
    });
    const result = await runtime.understandMedia("media-semantic-1");
    assert.equal(result.analysis.find(r => r.capability === "audio")?.outcome, expected);
    assert.equal(result.analysis.find(r => r.capability === "visual")?.outcome, "successful_empty");
    assert.doesNotMatch(JSON.stringify(result.analysis), /private|token|secret/);
    assert.equal((await runtime.planRoughCut({})).diagnostics?.nextAction, "review_footage");
  }
});

test("incomplete speech coverage remains distinct from complete analysis", async () => {
  const runtime = new AgentVideoRuntime(semanticFixture().adapter, {
    speechAnalyzer: { analyze: async () => ({ words: [], observedRange: { start: 0, end: 2 } }) },
    metadataAnalyzer: new FixtureMetadataAnalyzer(),
  });
  const { analysis } = await runtime.understandMedia("media-semantic-1");
  assert.equal(analysis.find(r => r.capability === "speech")?.outcome, "partial");
  assert.equal(analysis.find(r => r.capability === "metadata")?.outcome, "analyzed");
});

test("passive headless diagnostics retain failures and identify replaced sources", async () => {
  const { adapter } = semanticFixture();
  const snapshot = await adapter.readProject();
  let runs = 0;
  const store = new InMemorySemanticMediaIndexStore();
  const runtime = new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: store,
    visualAnalyzer: { analyze: async () => { runs++; throw new Error("ANALYZER_TIMEOUT: private"); } },
  });
  const unavailable = await runtime.understandMediaInProject("media-semantic-1", snapshot);
  unavailable.metadata = { usableRanges: [{ start: 1, end: 2 }] };
  await store.save(unavailable);
  const failed = await runtime.planRoughCutInProject({}, snapshot);
  assert.deepEqual(failed.shots, []);
  assert.equal(failed.diagnostics?.counts.indexed, 0);
  assert.equal(failed.diagnostics?.readiness.visual, "timeout");
  assert.equal(failed.diagnostics?.nextAction, "repair_provider");
  const multiple = structuredClone(snapshot);
  const first = multiple.media[0]!;
  first.mediaId = "first";
  first.analysis = [{ capability: "visual", status: "unavailable", outcome: "timeout" }];
  multiple.media.push({ ...first, mediaId: "second", analysis: [
    { capability: "visual", status: "unavailable", outcome: "dependency_missing" },
  ] });
  const failures = await runtime.planRoughCutInProject({}, multiple);
  assert.equal(failures.diagnostics?.readiness.visual, "failed");
  assert.equal(failures.diagnostics?.nextAction, "repair_provider");
  assert.equal(failures.diagnostics?.counts.indexed, 0);
  first.analysis = [{ capability: "visual", status: "analyzed", outcome: "successful_empty",
    provenance: { source: { mediaId: first.mediaId, source: first.source },
      analyzer: { id: "framekit.visual", provider: "unknown" }, ranges: [] } }];
  const partial = await runtime.planRoughCutInProject({}, multiple);
  assert.equal(partial.diagnostics?.readiness.visual, "partial");
  assert.equal(partial.diagnostics?.counts.indexed, 1);
  assert.equal(partial.diagnostics?.nextAction, "review_footage");
  const recorded = structuredClone(snapshot);
  recorded.media[0]!.analysis = [{ capability: "visual", status: "unavailable",
    outcome: "private-command" as never, reason: "private-token" }];
  recorded.media[0]!.analysisRevision = recorded.revision.id;
  const safe = await runtime.planRoughCutInProject({}, recorded);
  assert.doesNotMatch(JSON.stringify(safe.diagnostics), /private/);
  const configured = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer() });
  recorded.media[0]!.analysis = [{ capability: "visual", status: "unavailable", outcome: "unconfigured" }];
  assert.equal((await configured.planRoughCutInProject({}, recorded)).diagnostics?.nextAction, "analyze_source");
  snapshot.media[0]!.sourceDigest = "changed";
  const replaced = await runtime.planRoughCutInProject({}, snapshot);
  assert.equal(replaced.diagnostics?.cause, "stale_evidence");
  const original = await adapter.readProject();
  const visual = new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: new InMemorySemanticMediaIndexStore(), visualAnalyzer: new FixtureVisualAnalyzer(),
  });
  await visual.understandMediaInProject("media-semantic-1", original);
  const oldSubject = await visual.planRoughCutInProject({ subject: "person" }, snapshot);
  assert.deepEqual(oldSubject.shots, []);
  assert.equal(oldSubject.diagnostics?.cause, "stale_evidence");
  assert.equal(oldSubject.candidateDiagnostics?.rejected.stale, 1);
  const unrelated = await visual.planRoughCutInProject({ subject: "unrelated" }, snapshot);
  assert.notEqual(unrelated.diagnostics?.cause, "stale_evidence");
  assert.equal(unrelated.candidateDiagnostics?.rejected.stale, 0);
  assert.equal(runs, 1);
});

test("rough-cut validation and recovery follow the selected source", async () => {
  const { adapter } = semanticFixture();
  const snapshot = await adapter.readProject();
  const seen: string[] = [];
  const runtime = new AgentVideoRuntime(adapter, {
    visualAnalyzer: new FixtureVisualAnalyzer(),
    audioAnalyzer: {
      async validateSource({ media }) { seen.push(media.mediaId); },
      async analyze() { throw new Error("unexpected analysis"); },
    },
  });
  const semantic = { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [{ start: 0, end: 1 }] };
  snapshot.media = [
    { mediaId: "a", source: "a.mov", mediaKind: "video", semantic,
      metadata: { usableRanges: semantic.usableRanges }, analysis: [{ capability: "metadata", status: "analyzed" }] },
    { mediaId: "b", source: "b.mov", mediaKind: "video",
      analysis: [{ capability: "visual", status: "unavailable", outcome: "timeout" }] },
  ];
  const ready = await runtime.planRoughCutInProject({ query: "a.mov" }, snapshot);
  assert.deepEqual(ready.shots, []);
  assert.equal(ready.candidateDiagnostics?.rejected.retrievalOnly, 1);
  assert.equal(ready.diagnostics?.cause, "no_query_matches");
  assert.equal(ready.diagnostics?.nextAction, "change_query");
  assert.deepEqual(seen, ["a"]);
  const failed = await runtime.planRoughCutInProject({ query: "b.mov" }, snapshot);
  assert.equal(failed.diagnostics?.cause, "no_ranges");
  assert.equal(failed.diagnostics?.readiness.visual, "timeout");
  assert.equal(failed.diagnostics?.nextAction, "repair_provider");
  assert.equal((await runtime.planRoughCutInProject({ query: "c.mov" }, snapshot)).diagnostics?.nextAction, "change_query");
});

test("digestless records do not imply replacement and invalid noise stays private", async () => {
  const { adapter } = semanticFixture();
  const snapshot = await adapter.readProject();
  delete snapshot.media[0]!.sourceDigest;
  const store = new InMemorySemanticMediaIndexStore();
  const runtime = new AgentVideoRuntime(adapter, { semanticMediaIndexStore: store });
  await runtime.understandMediaInProject("media-semantic-1", snapshot);
  const plan = await runtime.planRoughCutInProject({}, snapshot);
  assert.equal(plan.diagnostics?.cause, "no_ranges");
  assert.equal(plan.diagnostics?.nextAction, "configure_provider");
  const withNoise = new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: store,
    noiseAnalyzer: { analyze: async () => ({ valid: false, invalidReason: "private-noise",
      noiseFloorDb: -60, recommendedReductionDb: 3, confidence: 0, affectedRanges: [] }) },
  });
  const result = await withNoise.understandMedia("media-semantic-1");
  assert.equal(result.analysis.find(r => r.capability === "noise")?.outcome, "invalid_output");
  assert.equal(result.noise, undefined);
  assert.doesNotMatch(JSON.stringify([result, await store.list(), await withNoise.inspectProject()]), /private-noise/);
});

async function visualPlanFixture(mixed = false) {
  const { adapter } = semanticFixture();
  const scenes = Array.from({ length: 5 }, (_, i) => ({
    id: `cut-${i}`, start: i * 2, end: i * 2 + 2, label: i === 3 ? "pour" : "hold", confidence: 0.6,
  }));
  adapter.replaceMedia({
    visual: { scenes, subjects: [], keyframes: [], motion: { label: "static", score: 0 } },
    speech: { words: [{ text: "talk", start: 1, end: 2, confidence: 0.99 }] },
  });
  const store = new InMemorySemanticMediaIndexStore();
  const options = { visualAnalyzer: new FixtureVisualAnalyzer(), semanticMediaIndexStore: store,
    ...(mixed ? { speechAnalyzer: new FixtureSpeechAnalyzer() } : {}) };
  const runtime = new AgentVideoRuntime(adapter, options);
  const understanding = await runtime.understandMedia("media-semantic-1");
  return { runtime, adapter, options, understanding };
}

test("five adjacent static scenes survive merged coverage and persisted reload", async () => {
  const { runtime, adapter, options, understanding } = await visualPlanFixture();
  assert.deepEqual(understanding.semantic.usableRanges, [{ start: 0, end: 10 }]);
  for (const reader of [runtime, new AgentVideoRuntime(adapter, options)]) {
    const plan = await reader.planRoughCut({ query: "  " });
    assert.deepEqual(plan.shots.map(s => [s.range.start, s.range.end, s.visualEvidence?.id, s.confidence]),
      Array.from({ length: 5 }, (_, i) => [2 * i, 2 * i + 2, `cut-${i}`, 0.6]));
    assert.deepEqual(plan.shots[0]?.visualEvidence?.analyzer, options.visualAnalyzer.descriptor);
    assert.deepEqual(plan.shots[0]?.matchedProperties, []);
    assert.equal(plan.candidateDiagnostics?.candidateCount, 5);
  }
});

test("visual intent overrides conflicting speech while ordinary dialogue stays speech-first", async () => {
  const { runtime } = await visualPlanFixture(true);
  assert.equal((await runtime.planRoughCut({})).shots[0]?.evidence?.transcript, "talk");
  for (const request of [{ scene: "pour" }, { query: "pour" }, { motion: "static" as const, query: "pour" }]) {
    const plan = await runtime.planRoughCut({ ...request, range: { start: 6.25, end: 7.5 } });
    assert.deepEqual(plan.shots.map(s => s.range), [{ start: 6.25, end: 7.5 }]);
    assert.equal(plan.shots[0]?.confidence, 0.6);
  }
  assert.equal((await runtime.planRoughCut({ capabilities: ["visual"] })).shots.length, 5);
});

test("retrieval cues and untimed fallback cannot confirm an action", async () => {
  const { runtime } = await visualPlanFixture();
  assert.equal((await runtime.indexMedia({ query: "interview" })).length, 1);
  const plan = await runtime.planRoughCut({ query: "interview" });
  assert.deepEqual(plan.shots, []);
  assert.equal(plan.candidateDiagnostics?.rejected.retrievalOnly, 1);
  assert.deepEqual(plan.candidateDiagnostics?.missingActions, ["interview"]);
  assert.equal(plan.diagnostics?.cause, "no_query_matches");
  assert.equal(plan.diagnostics?.counts.candidates, plan.candidateDiagnostics?.candidateCount);
  const { adapter } = semanticFixture();
  const tagged = new AgentVideoRuntime(adapter, {
    visualAnalyzer: new FixtureVisualAnalyzer(),
    metadataAnalyzer: { async analyze() { return { subjects: [{ value: "tea", confidence: 0.9 }] }; } },
  });
  await tagged.understandMedia("media-semantic-1");
  const miss = await tagged.planRoughCut({ query: "tea" });
  assert.deepEqual(miss.shots, []);
  assert.equal(miss.candidateDiagnostics?.rejected.noMatch, 2);
  assert.equal(miss.candidateDiagnostics?.rejected.retrievalOnly, 0);
  assert.equal(miss.diagnostics?.cause, "no_query_matches");
  assert.equal(miss.diagnostics?.nextAction, "change_query");

  adapter.replaceMedia({ metadata: { usableRanges: [{ start: 0, end: 12 }], scenes: [{ value: "pour", confidence: 1 }] } });
  const fallback = new AgentVideoRuntime(adapter, { metadataAnalyzer: new FixtureMetadataAnalyzer() });
  await fallback.understandMedia("media-semantic-1");
  const result = await fallback.planRoughCut({ query: "pour" });
  assert.equal(result.shots[0]?.confidence, 0);
  assert.deepEqual(result.shots[0]?.matchedProperties, []);
  assert.deepEqual(result.candidateDiagnostics?.missingActions, ["pour"]);
});

test("overlapping actions retain distinct boundaries and strongest exact repeat", async () => {
  const { adapter } = semanticFixture();
  const long = { start: 0, end: 12, label: "hold", id: "long" };
  adapter.replaceMedia({ visual: { scenes: [long], subjects: [
    { id: "weak", label: "pour", start: 2, end: 5, confidence: 0.2 },
    { id: "strong", label: "pour", start: 2, end: 5, confidence: 0.9 },
    { id: "other", label: "pour", start: 3, end: 6, confidence: 0.8 },
  ], keyframes: [] } });
  const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer() });
  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ subject: "pour" });
  assert.deepEqual(plan.shots.map(s => s.visualEvidence?.id), ["strong", "other"]);
  assert.equal(plan.candidateDiagnostics?.rejected.duplicate, 1);
  const take = await runtime.planRoughCut({ scene: "hold" });
  assert.deepEqual(take.shots.map(s => s.range), [{ start: 0, end: 12 }]);
  assert.equal(take.shots[0]?.visualEvidence?.confidence, null);
});

test("replaced source cannot supply persisted shots", async () => {
  const { adapter, options } = await visualPlanFixture();
  adapter.replaceMedia({ sourceDigest: "sha256:changed" });
  const plan = await new AgentVideoRuntime(adapter, options).planRoughCut({ scene: "pour" });
  assert.deepEqual(plan.shots, []);
  assert.deepEqual(plan.candidateDiagnostics?.missingActions, ["pour"]);
});

test("combined scene and subject require overlapping support inside provider coverage", async () => {
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ visual: {
    scenes: [{ id: "prep", label: "prep", start: 0, end: 5 }],
    subjects: [{ id: "pour", label: "pour", confidence: 0.7, start: 2, end: 8 }],
    keyframes: [],
  } });
  const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer() });
  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ scene: "prep", subject: "pour" });
  assert.deepEqual(plan.shots.map(s => s.range), [{ start: 2, end: 5 }]);
  assert.deepEqual(plan.candidateDiagnostics?.missingActions, []);
  assert.equal((await runtime.planRoughCut({ scene: "prep", subject: "pour", range: { start: 6, end: 7 } })).shots.length, 0);
});

test("source-relative rational intervals respect measured coverage without merging adjacent cuts", async () => {
  const { adapter, options, understanding } = await visualPlanFixture();
  const visual = understanding.analysis.find(record => record.capability === "visual")!;
  const exact = { start: 2, end: 4, startTime: { value: "2000", timescale: "1000" },
    durationTime: { value: "2000", timescale: "1000" } };
  Object.assign(understanding.visual!.scenes[1]!, exact);
  visual.provenance!.ranges = [{ start: 1, end: 5 }];
  // Mutated coverage cannot be replayed from the cache. Exercise interval math on the handcrafted input directly.
  await options.semanticMediaIndexStore.save(understanding);
  const cached = await new AgentVideoRuntime(adapter, options).planRoughCut({});
  assert.deepEqual(cached.shots, []);
  const plan = planRoughCut([{ ...understanding, analysisRevision: understanding.analysisRevision.id }],
    understanding.analysisRevision, {});
  assert.deepEqual(plan.shots.map(s => s.range), [{ start: 1, end: 2 }, exact, { start: 4, end: 5 }]);
});

test("overlapping provider coverage never repeats a shot", async () => {
  const { adapter, options, understanding } = await visualPlanFixture();
  const record = understanding.analysis.find(r => r.capability === "visual")!;
  record.provenance!.ranges = [{ start: 5, end: 10 }, { start: 0, end: 7 }];
  // Mutated coverage cannot be replayed from the cache. Exercise interval math on the handcrafted input directly.
  await options.semanticMediaIndexStore.save(understanding);
  const cached = await new AgentVideoRuntime(adapter, options).planRoughCut({});
  assert.deepEqual(cached.shots, []);
  const result = planRoughCut([{ ...understanding, analysisRevision: understanding.analysisRevision.id }],
    understanding.analysisRevision, {});
  assert.deepEqual(result.shots.map(s => [s.range.start, s.range.end]), [[0, 2], [2, 4], [4, 6], [6, 8], [8, 10]]);
});

test("invalid scenes cannot support combined visual matches", async () => {
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ visual: { scenes: [{ id: "bad", start: 0, end: 5, label: "prep", confidence: 2 }],
    subjects: [{ id: "action", label: "pour", confidence: 0.8, start: 2, end: 4 }], keyframes: [] } });
  const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer() });
  await runtime.understandMedia("media-semantic-1");
  assert.deepEqual((await runtime.planRoughCut({ scene: "prep", subject: "pour" })).shots, []);
});

test("targeted planning validates matching project sources only", async () => {
  const { adapter, options, understanding } = await visualPlanFixture();
  const unrelated = structuredClone(understanding);
  unrelated.sourceIdentity.mediaId = unrelated.mediaId = "outside-project";
  unrelated.sourceIdentity.sourceDigest = "sha256:other";
  await options.semanticMediaIndexStore.save(unrelated);
  const calls: string[] = [];
  const speechAnalyzer = Object.assign(new FixtureSpeechAnalyzer(), {
    async validateSource({ media }: { media: MediaContext }) { calls.push(media.mediaId); },
  });
  const runtime = new AgentVideoRuntime(adapter, { ...options, speechAnalyzer });
  await runtime.planRoughCut({ scene: "missing" });
  assert.deepEqual(calls, []);
  await runtime.planRoughCut({ scene: "pour" });
  assert.deepEqual(calls, ["media-semantic-1"]);

  for (const store of [undefined, new InMemorySemanticMediaIndexStore()]) {
    let validations = 0;
    const visualAnalyzer = Object.assign(new FixtureVisualAnalyzer(), {
      async validateSource() { validations++; },
    });
    const live = new AgentVideoRuntime(adapter, { visualAnalyzer, semanticMediaIndexStore: store });
    await live.understandMedia("media-semantic-1");
    validations = 0;
    await live.planRoughCut({ scene: "missing" });
    assert.equal(validations, 0);
    assert.equal((await live.planRoughCut({ scene: "pour" })).shots.length, 1);
    assert.ok(validations > 0);
    validations = 0;
    await live.inspectProject();
    assert.equal(validations, 1);
  }
});

test("rejected providers and failed source validation report stale matches", async () => {
  for (const store of [undefined, new InMemorySemanticMediaIndexStore()]) {
    const { adapter } = await visualPlanFixture();
    const visualAnalyzer = new FixtureVisualAnalyzer();
    const live = new AgentVideoRuntime(adapter, { visualAnalyzer, semanticMediaIndexStore: store });
    await live.understandMedia("media-semantic-1");
    visualAnalyzer.descriptor.version = "changed";
    const plan = await live.planRoughCut({ scene: "pour" });
    assert.deepEqual(plan.shots, []);
    assert.equal(plan.candidateDiagnostics?.rejected.stale, 1);
    assert.equal(plan.candidateDiagnostics?.rejected.noMatch, 0);
  }
  const { adapter, options } = await visualPlanFixture();
  const changed = new FixtureVisualAnalyzer();
  changed.descriptor.version = "2";
  const failing = Object.assign(new FixtureSpeechAnalyzer(), {
    async validateSource() { throw new Error("offline"); },
  });
  for (const override of [{ visualAnalyzer: changed }, { speechAnalyzer: failing }]) {
    const runtime = new AgentVideoRuntime(adapter, { ...options, ...override });
    const plan = await runtime.planRoughCut({ scene: "pour" });
    assert.deepEqual(plan.shots, []);
    assert.equal(plan.candidateDiagnostics?.rejected.stale, 1);
    assert.equal(plan.candidateDiagnostics?.rejected.noMatch, 0);
  }
});

test("overlapping supporting scenes share footage but adjacent cuts stay separate", async () => {
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ visual: {
    scenes: [[0, 5], [2, 6], [6, 8]].map(([start, end], i) => ({ id: String(i), start: start!, end: end!, label: "prep" })),
    subjects: [{ id: "action", label: "pour", confidence: 0.8, start: 1, end: 8 }], keyframes: [],
  } });
  const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer() });
  await runtime.understandMedia("media-semantic-1");
  const plan = await runtime.planRoughCut({ scene: "prep", subject: "pour" });
  assert.deepEqual(plan.shots.map(s => s.range), [{ start: 1, end: 6 }, { start: 6, end: 8 }]);
});

test("visual clipping preserves source ticks and rejects contradictory clocks", async () => {
  const { adapter, options, understanding } = await visualPlanFixture();
  const tick = (value: number) => ({ value: String(value), timescale: "1000" });
  const scenes = understanding.visual!.scenes;
  Object.assign(scenes[0]!, { startTime: tick(0), durationTime: tick(2000) });
  Object.assign(scenes[1]!, { startTime: tick(5000), durationTime: tick(2000) });
  Object.assign(scenes[2]!, { startTime: tick(4000), durationTime: tick(2400) });
  // Mutated coverage cannot be replayed from the cache. Exercise interval math on the handcrafted input directly.
  await options.semanticMediaIndexStore.save(understanding);
  const cached = await new AgentVideoRuntime(adapter, options).planRoughCut({});
  assert.deepEqual(cached.shots, []);
  const plan = planRoughCut([{ ...understanding, analysisRevision: understanding.analysisRevision.id }],
    understanding.analysisRevision, { range: { start: 0.011, end: 6 } });
  assert.deepEqual(plan.shots.map(s => s.range), [
    { start: 0.011, end: 2, startTime: tick(11), durationTime: tick(1989) },
  ]);
});

test("mixed sources clamp speech before collecting words and never escape visual requests", async () => {
  const { runtime } = await visualPlanFixture(true);
  assert.deepEqual((await runtime.planRoughCut({ query: "pour", range: { start: 3, end: 5 } })).shots, []);
  assert.deepEqual((await runtime.planRoughCut({ query: "pour", range: { start: 1, end: 2 } })).shots, []);
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ speech: {
    words: [{ text: "before", start: 1, end: 2, confidence: 1 }, { text: "talk", start: 2, end: 3, confidence: 0.7 }],
    vadSegments: [{ kind: "speech", start: 1, end: 3 }],
  } });
  const reader = new AgentVideoRuntime(adapter, { visualAnalyzer: new FixtureVisualAnalyzer(), speechAnalyzer: new FixtureSpeechAnalyzer() });
  await reader.understandMedia("media-semantic-1");
  const bounded = await reader.planRoughCut({ query: "talk", range: { start: 2.25, end: 3.5 } });
  assert.deepEqual(bounded.shots.map(s => [s.range, s.evidence?.transcript, s.confidence]), [[{ start: 2.25, end: 3 }, "talk", 0.7]]);
  assert.deepEqual((await reader.planRoughCut({})).shots.map(s => s.range), [{ start: 1, end: 3 }]);
});

const visualId = "media-semantic-1";
function labeledVisual(label: string, samplingPolicy = "dense") {
  return {
    descriptor: { id: "fake", provider: "local", version: "1", model: "model",
      configurationDigest: "config", samplingPolicy, schemaVersion: 1 },
    async analyze() {
      return { scenes: [{ id: "s", label, start: 1, end: 4 }], subjects: [], keyframes: [],
        observedRange: { start: 0, end: 12 } };
    },
  };
}

test("visual restart distinguishes sampling policies and retains independent metadata", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "visual-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { adapter } = semanticFixture();
  const metadata = new FixtureMetadataAnalyzer();
  let calls = 0;
  const reasons: string[] = [];
  const open = (visualAnalyzer?: ReturnType<typeof labeledVisual>) => new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: new JsonSemanticMediaIndexStore(join(directory, "index.json")),
    visualAnalyzer, onVisualCacheMiss: (reason: string) => reasons.push(reason),
    metadataAnalyzer: { descriptor: metadata.descriptor, analyze: async (...args: Parameters<typeof metadata.analyze>) => {
      calls++;
      return metadata.analyze(...args);
    } },
  });
  await open(labeledVisual("pour")).understandMedia(visualId);
  const warm = await open(labeledVisual("unexpected")).understandMedia(visualId);
  assert.equal(warm.visual?.scenes[0]?.label, "pour");
  const next = open(labeledVisual("grind", "sparse"));
  const expired = await next.planRoughCut({ scene: "pour" });
  assert.deepEqual(expired.shots, []);
  assert.equal(expired.diagnostics?.cause, "stale_evidence");
  assert.equal(expired.diagnostics?.readiness.visual, "stale");
  assert.equal((await next.planRoughCut({ scene: "unrelated" })).diagnostics?.cause, "no_query_matches");
  assert.equal((await next.understandMedia(visualId)).visual?.scenes[0]?.label, "grind");
  assert.equal(calls, 1);
  assert.ok(reasons.includes("identity-mismatch"));
  assert.equal((await open().planRoughCut({ scene: "grind" })).shots.length, 0);
  assert.equal((await open().indexMedia({ environment: "studio" })).length, 1);
  adapter.replaceMedia({ sourceDigest: "new" });
  assert.equal((await next.indexMedia({ scene: "grind" })).length, 0);
});

test("visual cache rejects legacy, partial, mixed and unverifiable records", async () => {
  const { adapter } = semanticFixture();
  const store = new InMemorySemanticMediaIndexStore();
  const open = (label: string) => new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: store, visualAnalyzer: labeledVisual(label),
  });
  const original = await open("old").understandMedia(visualId);
  const restarted = new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: store, visualAnalyzer: labeledVisual("new", "changed"),
  });
  const stale = await restarted.planRoughCut({ scene: "old" });
  assert.deepEqual(stale.shots, []);
  assert.equal(stale.diagnostics?.cause, "stale_evidence");
  assert.equal(stale.diagnostics?.readiness.visual, "stale");
  assert.notEqual((await restarted.planRoughCut({ scene: "other" })).diagnostics?.cause, "stale_evidence");
  for (const change of ["legacy", "partial", "mixed", "empty", "revision", "schema", "source"]) {
    const entry = structuredClone(original);
    const record = entry.analysis.find(item => item.capability === "visual")!;
    if (change === "legacy") delete record.provenance!.visualDigest;
    if (change === "partial") record.provenance!.ranges = [{ start: 0, end: 3 }];
    if (change === "mixed") entry.analysis.push({ ...structuredClone(record), status: "unavailable" });
    if (change === "empty") entry.visual!.scenes = [];
    if (change === "revision") entry.analysisRevision.id = "other";
    if (change === "schema") Object.assign(record.provenance!.analyzer, { schemaVersion: 2 });
    if (change === "source") record.provenance!.source = { ...entry.sourceIdentity, sourceDigest: "other" };
    await store.save(entry);
    assert.equal((await open("new").indexMedia({ scene: "old" })).length, 0, change);
    assert.equal((await open("new").understandMedia(visualId)).visual?.scenes[0]?.label, "new", change);
  }
});

test("failed, empty and short visual refreshes never become warm hits", async () => {
  const { adapter } = semanticFixture();
  const emptyStore = new InMemorySemanticMediaIndexStore();
  const provider = labeledVisual("empty");
  const first = new AgentVideoRuntime(adapter, { semanticMediaIndexStore: emptyStore,
    visualAnalyzer: { ...provider, async analyze() { return { ...await provider.analyze(), scenes: [] }; } } });
  await first.understandMedia(visualId);
  assert.equal((await first.planRoughCut({})).diagnostics?.readiness.visual, "successful_empty");
  const changed = new AgentVideoRuntime(adapter, { semanticMediaIndexStore: emptyStore,
    visualAnalyzer: labeledVisual("new", "changed") });
  const plan = await changed.planRoughCut({});
  assert.equal(plan.diagnostics?.cause, "stale_evidence");
  assert.equal(plan.diagnostics?.counts.indexed, 0);
  for (const mode of ["failed", "empty", "partial", "unknown"]) {
    const store = new InMemorySemanticMediaIndexStore();
    const open = (visualAnalyzer: import("@framekit/runtime").VisualAnalyzer) =>
      new AgentVideoRuntime(adapter, { semanticMediaIndexStore: store, visualAnalyzer });
    await open(labeledVisual("old", "previous")).understandMedia(visualId);
    const fake = labeledVisual("bad");
    const result = await open({ ...fake, async analyze() {
      if (mode === "failed") throw new Error("sensitive command details");
      const output = await fake.analyze();
      if (mode === "empty") output.scenes = [];
      return { ...output, observedRange: mode === "unknown" ? undefined : { start: 0, end: 5 } };
    } }).understandMedia(visualId);
    assert.equal(JSON.stringify(result).includes("sensitive command"), false);
    assert.equal((await open(fake).indexMedia({ scene: "bad" })).length, 0);
    assert.equal((await open(labeledVisual("fresh")).understandMedia(visualId)).visual?.scenes[0]?.label, "fresh");
  }
});

test("a late provider cannot overwrite a newer visual completion", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "visual-race-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { adapter } = semanticFixture();
  const store = () => new JsonSemanticMediaIndexStore(join(directory, "index.json"));
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const slow = labeledVisual("slow");
  const first = new AgentVideoRuntime(adapter, { semanticMediaIndexStore: store(),
    visualAnalyzer: { ...slow, async analyze() { started(); await wait; return slow.analyze(); } } });
  const pending = first.understandMedia(visualId);
  await ready;
  await new AgentVideoRuntime(adapter, { semanticMediaIndexStore: store(),
    visualAnalyzer: labeledVisual("fast", "other") }).understandMedia(visualId);
  release();
  await assert.rejects(pending, /STALE_CONTEXT/);
  assert.equal((await store().list())[0]?.visual?.scenes[0]?.label, "fast");
  assert.equal((await first.indexMedia({ scene: "slow" })).length, 0);
});

test("command visual identity binds effective configuration without exposing it", () => {
  const descriptor = (command: string, model: string, value: string) => createCommandAnalyzers({
    visualCommand: command, visualModelIdentity: model, visualProviderVersion: "1",
    visualEnvironment: { SETTING: value },
  }).visualAnalyzer!.descriptor;
  const original = descriptor("private-command", "a", "secret");
  assert.deepEqual(original, descriptor("private-command", "a", "secret"));
  assert.doesNotMatch(JSON.stringify(original), /private-command|secret/);
  assert.notDeepEqual(original, descriptor("other", "a", "secret"));
  assert.notDeepEqual(original, descriptor("private-command", "b", "secret"));
  assert.notDeepEqual(original, descriptor("private-command", "a", "changed"));
});

test("attached visual evidence cannot survive provider drift or incomplete coverage", async () => {
  const { adapter } = semanticFixture();
  const visualAnalyzer = labeledVisual("old");
  const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer });
  await runtime.understandMedia(visualId);
  visualAnalyzer.descriptor.model = "new";
  assert.equal((await runtime.inspectMedia(visualId)).semantic?.scenes[0]?.value, undefined);
  assert.equal((await runtime.planRoughCut({ scene: "old" })).diagnostics?.cause, "stale_evidence");
  assert.equal((await runtime.planRoughCut({ scene: "old" })).shots.length, 0);
  assert.equal((await runtime.planRoughCut({})).diagnostics?.cause, "stale_evidence");
  const partial = new AgentVideoRuntime(adapter, { visualAnalyzer: {
    ...visualAnalyzer, async analyze() {
      return { ...await visualAnalyzer.analyze(), observedRange: { start: 0, end: 3 } };
    },
  } });
  await partial.understandMedia(visualId);
  assert.equal((await partial.planRoughCut({ scene: "old" })).shots.length, 0);
});

test("one command across restarts binds model, environment and physical source bytes", async (t) => {
  const { writeFile, readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const directory = await mkdtemp(join(tmpdir(), "visual-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "media");
  const command = join(directory, "analyzer");
  const calls = join(directory, "calls");
  const path = join(directory, "index.json");
  await writeFile(source, "original");
  await writeFile(command, `#!/bin/sh
cat >/dev/null
echo called >> "$CALLS"
printf '{"scenes":[{"id":"s","start":1,"end":2,"label":"%s"}],"subjects":[],"keyframes":[],"observedRange":{"start":0,"end":12}}' "$LABEL"
`, { mode: 0o755 });
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ source, sourceDigest: createHash("sha256").update("original").digest("hex") });
  const open = (model: string, label: string) => new AgentVideoRuntime(adapter, {
    ...createCommandAnalyzers({ visualCommand: command, visualModelIdentity: model, visualProviderVersion: "1",
      visualEnvironment: { LABEL: label, CALLS: calls, TOKEN: "secret-value" } }),
    semanticMediaIndexStore: new JsonSemanticMediaIndexStore(path),
  });
  for (const [model, label] of [["a", "pour"], ["a", "pour"], ["b", "pour"], ["b", "grind"]] as const) {
    assert.equal((await open(model, label).understandMedia(visualId)).visual?.scenes[0]?.label, label);
  }
  assert.equal((await readFile(calls, "utf8")).trim().split("\n").length, 3);
  assert.doesNotMatch(await readFile(path, "utf8"), /secret-value|\/analyzer"/);
  const attached = open("b", "grind");
  await attached.understandMedia(visualId);
  assert.equal((await attached.inspectMedia(visualId)).visual?.scenes[0]?.label, "grind");
  await writeFile(source, "replacement");
  assert.equal((await attached.inspectMedia(visualId)).visual, undefined);
  assert.equal((await attached.inspectProject()).media[0]?.semantic?.scenes[0], undefined);
  assert.equal((await open("b", "grind").planRoughCut({ scene: "grind" })).shots.length, 0);
  assert.equal((await open("b", "grind").understandMedia(visualId)).visual, undefined);
});

test("contradictory visual observations cannot be replayed as complete", async () => {
  const { adapter } = semanticFixture();
  for (const invalid of [{ end: 13 }, { start: -1 }, { start: 4 }, { confidence: 2 }]) {
    const store = new InMemorySemanticMediaIndexStore();
    const fake = labeledVisual("invalid");
    const open = (visualAnalyzer: import("@framekit/runtime").VisualAnalyzer) =>
      new AgentVideoRuntime(adapter, { semanticMediaIndexStore: store, visualAnalyzer });
    await open({ ...fake, async analyze() {
      const output = await fake.analyze();
      Object.assign(output.scenes[0]!, invalid);
      return output;
    } }).understandMedia(visualId);
    assert.equal((await open(fake).indexMedia({ scene: "invalid" })).length, 0);
    const result = await open(labeledVisual("fresh")).understandMedia(visualId);
    assert.equal(result.visual?.scenes[0]?.label, "fresh");
  }
});

test("unverified project labels cannot reach rough cuts through inactive records", async () => {
  const { adapter } = semanticFixture();
  const entry = await new AgentVideoRuntime(adapter, { visualAnalyzer: labeledVisual("stale") }).understandMedia(visualId);
  for (const status of [undefined, "available", "unavailable"] as const) {
    adapter.replaceMedia({ visual: entry.visual, semantic: entry.semantic,
      analysis: status ? [{ capability: "visual", status }] : undefined });
    const runtime = new AgentVideoRuntime(adapter);
    assert.equal((await runtime.indexMedia({ scene: "stale" })).length, 0);
    assert.equal((await runtime.planRoughCut({ scene: "stale" })).shots.length, 0);
  }
});

test("failed speech retries independently while visual configuration changes", async () => {
  const { adapter } = semanticFixture();
  const store = new InMemorySemanticMediaIndexStore();
  const metadata = new FixtureMetadataAnalyzer();
  let speechCalls = 0, metadataCalls = 0;
  const open = (policy: string) => new AgentVideoRuntime(adapter, {
    semanticMediaIndexStore: store, visualAnalyzer: labeledVisual(policy, policy),
    speechAnalyzer: { async analyze() { speechCalls++; throw new Error("offline"); } },
    metadataAnalyzer: { descriptor: metadata.descriptor, async analyze(input) {
      if (++metadataCalls > 1) throw new Error("unavailable");
      return metadata.analyze(input);
    } },
  });
  await open("first").understandMedia(visualId);
  const refreshed = await open("second").understandMedia(visualId);
  assert.equal(speechCalls, 2);
  assert.equal(metadataCalls, 1);
  assert.equal(refreshed.semantic.environments[0]?.value, "studio");
  assert.equal(refreshed.semantic.scenes[0]?.value, "second");
});

test("index publication recovers a dead owner without stealing a live lock", async (t) => {
  const { mkdir, writeFile, readFile, unlink } = await import("node:fs/promises");
  const { spawnSync } = await import("node:child_process");
  const directory = await mkdtemp(join(tmpdir(), "visual-owner-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "index.json");
  const lock = path + ".lock";
  await mkdir(lock);
  const owner = (pid: number) => join(lock, pid + "-e448189a-48fd-4469-b720-35b297697222");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(child.status, 0);
  await writeFile(owner(child.pid), "");
  const store = new JsonSemanticMediaIndexStore(path);
  const entry = await new AgentVideoRuntime(semanticFixture().adapter).understandMedia(visualId);
  await store.save(entry);
  await mkdir(lock);
  await writeFile(owner(process.pid), "");
  const original = await readFile(path, "utf8");
  const pending = store.save({ ...entry, mediaId: "another", sourceIdentity: { ...entry.sourceIdentity, mediaId: "another" } });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(await readFile(path, "utf8"), original);
  await unlink(owner(process.pid));
  await pending;
  assert.equal((await store.list()).length, 2);
});

test("fresh unpinned analysis rejects observations outside declared coverage", async () => {
  const { adapter } = semanticFixture();
  for (const start of [0, 2, 5]) {
    const runtime = new AgentVideoRuntime(adapter, { visualAnalyzer: { async analyze() {
      return { ...await labeledVisual("pour").analyze(), observedRange: { start, end: start + 4 } };
    } } });
    const result = await runtime.understandMedia(visualId);
    assert.equal(result.visual?.scenes[0]?.label, start === 0 ? "pour" : undefined);
    assert.equal(result.analysis.find(item => item.capability === "visual")?.outcome, start === 0 ? "partial" : "invalid_output");
    assert.equal(result.analysis.find(item => item.capability === "visual")?.status, start === 0 ? "analyzed" : "unavailable");
  }
});

test("provider drift during source validation aborts current and persisted reads", async () => {
  for (const persisted of [true, false]) {
    for (const plan of [true, false]) {
      const { adapter } = semanticFixture();
      const fake = labeledVisual("old");
      const options = {
        semanticMediaIndexStore: persisted ? new InMemorySemanticMediaIndexStore() : undefined,
        visualAnalyzer: { ...fake, async validateSource() { fake.descriptor.model = "new"; } },
      };
      const runtime = new AgentVideoRuntime(adapter, options);
      await runtime.understandMedia(visualId);
      const reader = persisted ? new AgentVideoRuntime(adapter, options) : runtime;
      const query = { scene: "old" };
      await assert.rejects(plan ? reader.planRoughCut(query) : reader.indexMedia(query), /STALE_CONTEXT/);
    }
  }
});

test("orphaned semantic labels cannot supply shot ranges", async () => {
  const { adapter } = semanticFixture();
  const entry = await new AgentVideoRuntime(adapter, { visualAnalyzer: labeledVisual("old") }).understandMedia(visualId);
  adapter.replaceMedia({ visual: undefined, metadata: undefined, analysis: undefined,
    semantic: { ...entry.semantic, transcript: "retained words" } });
  const runtime = new AgentVideoRuntime(adapter);
  assert.equal((await runtime.planRoughCut({ scene: "old" })).shots.length, 0);
  const [item] = await runtime.indexMedia({ query: "retained" });
  assert.equal(item?.semantic.transcript, "retained words");
  assert.deepEqual(item?.semantic.usableRanges, []);
});

test("duplicate media slots reject refresh and preserve the exact document", async (t) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const directory = await mkdtemp(join(tmpdir(), "visual-duplicate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "index.json");
  const store = new JsonSemanticMediaIndexStore(path);
  const entry = await new AgentVideoRuntime(semanticFixture().adapter, {
    semanticMediaIndexStore: store, visualAnalyzer: labeledVisual("old"),
  }).understandMedia(visualId);
  const publish = await store.beginRefresh(visualId);
  const raw = JSON.stringify({ schemaVersion: 1, entries: [entry, { ...entry, visual: await labeledVisual("new").analyze() }] }, null, 2);
  await writeFile(path, raw);
  await assert.rejects(publish(entry), /SEMANTIC_INDEX_CORRUPT/);
  await assert.rejects(store.beginRefresh(visualId), /SEMANTIC_INDEX_CORRUPT/);
  await assert.rejects(store.list(), /SEMANTIC_INDEX_CORRUPT/);
  await assert.rejects(store.save(entry), /SEMANTIC_INDEX_CORRUPT/);
  assert.equal(await readFile(path, "utf8"), raw);
});

test("custom stores without atomic publication cannot save refreshes", async () => {
  let writes = 0;
  const runtime = new AgentVideoRuntime(semanticFixture().adapter, {
    visualAnalyzer: labeledVisual("new"),
    semanticMediaIndexStore: {
      load: async () => undefined, list: async () => [], save: async () => { writes++; },
    },
  });
  await assert.rejects(runtime.understandMedia(visualId), /SEMANTIC_INDEX_UNSUPPORTED/);
  assert.equal(writes, 0);
});

test("unlabeled ranges without evidence cannot become shots", async () => {
  const { adapter } = semanticFixture();
  adapter.replaceMedia({ visual: undefined, metadata: undefined, analysis: undefined, semantic: {
    scenes: [], subjects: [], environments: [], moods: [], timeOfDay: [], usableRanges: [{ start: 1, end: 4 }],
  } });
  const runtime = new AgentVideoRuntime(adapter);
  assert.equal((await runtime.planRoughCut({})).shots.length, 0);
  assert.deepEqual((await runtime.indexMedia())[0]?.semantic.usableRanges, []);
});
