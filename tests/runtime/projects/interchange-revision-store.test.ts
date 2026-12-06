import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileInterchangeRevisionStore,
  FramekitProjectStore,
  InMemoryAnalysisArtifactStore,
  InMemoryInterchangeRevisionStore,
  INTERCHANGE_DURABILITY_CONTRACT,
  INTERCHANGE_REVISION_SCHEMA_VERSION,
  InterchangeRevisionError,
  JsonCreativeBriefStore,
  acceptCreativeBrief,
  buildInterchangeSubsetManifest,
  buildInterchangeSelectionReference,
  computeInterchangeEnvelopeDigest,
  createEditDecisionPlan,
  decodeInterchangeRevisionEnvelope,
  extractDeclaredFcpxmlVersion,
  pinAnalysisEvidence,
  timelineIrDigest,
  toManagedFcpxmlArtifact,
  verifyLocalMediaSource,
  type CreativeBrief,
  type FramekitProjectDocument,
  type InterchangeEnvelopeMigration,
  type MediaSourceIdentity,
  type MediaUnderstanding,
  type PublishInterchangeRevisionRequest,
  type SemanticMediaIndexStore,
} from "@framekit/runtime";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function sha256Prefixed(input: string | Uint8Array): string {
  return `sha256:${sha256Hex(input)}`;
}

function sampleFcpxml(version = "1.11", clipName = "Opening", assetLocalId = "r2"): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    `<fcpxml version="${version}">`,
    "  <resources>",
    '    <format id="r1" frameDuration="1/30s" width="1920" height="1080" />',
    `    <asset id="${assetLocalId}" name="source.mov" start="0s" duration="10s" hasVideo="1" hasAudio="1">`,
    '      <media-rep kind="original-media" src="file:///fixtures/source.mov" />',
    "    </asset>",
    '    <asset id="r3" name="music.wav" start="0s" duration="10s" hasAudio="1">',
    '      <media-rep kind="original-media" src="file:///fixtures/music.wav" />',
    "    </asset>",
    '    <effect id="effect-basic-title" name="Basic Title" uid=".../Basic Title.moti" />',
    "  </resources>",
    "  <library>",
    '    <event uid="event-1" name="Event">',
    '      <project uid="project-1" name="Delivery">',
    '        <sequence format="r1" duration="5s">',
    "          <spine>",
    `            <asset-clip ref="${assetLocalId}" name="${clipName}" offset="0s" start="1s" duration="5s">`,
    '              <audio ref="r3" lane="-1" offset="1s" start="0s" duration="5s" role="music" />',
    '              <title ref="effect-basic-title" lane="1" offset="1s" duration="2s" name="Intro"><text><text-style ref="ts1">Intro</text-style></text></title>',
    "            </asset-clip>",
    "          </spine>",
    "        </sequence>",
    "      </project>",
    "    </event>",
    "  </library>",
    "</fcpxml>",
    "",
  ].join("\n");
}

async function createTempDir(prefix = "framekit-interchange-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeSampleSources(root: string): Promise<{
  videoPath: string;
  videoDigest: string;
  audioPath: string;
  audioDigest: string;
  videoSource: MediaSourceIdentity;
  audioSource: MediaSourceIdentity;
}> {
  const videoPath = join(root, "source.mov");
  const audioPath = join(root, "music.wav");
  const videoBytes = Buffer.from("synthetic-video-source-bytes-v1");
  const audioBytes = Buffer.from("synthetic-audio-source-bytes-v1");
  await writeFile(videoPath, videoBytes);
  await writeFile(audioPath, audioBytes);
  const videoDigest = sha256Hex(videoBytes);
  const audioDigest = sha256Hex(audioBytes);
  return {
    videoPath,
    videoDigest,
    audioPath,
    audioDigest,
    videoSource: {
      mediaId: "media-video-1",
      source: videoPath,
      sourceDigest: videoDigest,
      mediaKind: "video",
      duration: 10,
    },
    audioSource: {
      mediaId: "media-audio-1",
      source: audioPath,
      sourceDigest: audioDigest,
      mediaKind: "audio",
      duration: 10,
    },
  };
}

function makeProjectDocument(sources: Awaited<ReturnType<typeof writeSampleSources>>): FramekitProjectDocument {
  return {
    schemaVersion: 1,
    metadata: {
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    timeline: {
      schemaVersion: 1,
      project: { id: "proj-interchange", name: "Interchange Project" },
      sequence: {
        id: "seq-interchange",
        name: "Main",
        durationTime: { value: "5", timescale: "1" },
        frameDuration: { value: "1", timescale: "30" },
        occurrences: [
          {
            id: "occ-opening",
            name: "Opening",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "5", timescale: "1" },
            sourceStartTime: { value: "1", timescale: "1" },
            track: 0,
            role: "video",
            mediaId: sources.videoSource.mediaId,
          },
          {
            id: "occ-music",
            name: "Music bed",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "5", timescale: "1" },
            sourceStartTime: { value: "0", timescale: "1" },
            track: 1,
            role: "music",
            mediaId: sources.audioSource.mediaId,
            attachedTo: "occ-opening",
          },
        ],
        storyElements: [],
        markers: [],
        captions: [],
        titles: [
          {
            id: "title-intro",
            text: "Intro",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "2", timescale: "1" },
            lane: 1,
          },
        ],
      },
      resources: [
        {
          id: sources.videoSource.mediaId,
          name: "source.mov",
          mediaKind: "video",
          sourceKind: "local-file",
          source: sources.videoPath,
          sourceDigest: sources.videoDigest,
        },
        {
          id: sources.audioSource.mediaId,
          name: "music.wav",
          mediaKind: "audio",
          sourceKind: "local-file",
          source: sources.audioPath,
          sourceDigest: sources.audioDigest,
        },
      ],
      revision: {
        id: "rev-proj-1",
        sequence: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
      },
    },
  };
}

function makeManifest(
  sources: Awaited<ReturnType<typeof writeSampleSources>>,
  xmlVersion = "1.11",
  assetLocalId = "r2",
) {
  return buildInterchangeSubsetManifest({
    subsetId: "framekit-fcpxml-subset-v1",
    xmlVersion,
    supportedFeatures: ["basic-title", "negative-audio-lanes", "primary-asset-clips", "rational-timing"],
    unsupportedFeatures: [],
    degradedFeatures: [],
    targetDeclaration: {
      libraryUid: "lib-1",
      eventUid: "event-1",
      projectUid: "project-1",
      sequenceUid: "seq-1",
      nativeTargetIdentity: "unverified",
    },
    documentLocalIds: [
      { elementKind: "format", localId: "r1", scope: "document-local" },
      {
        elementKind: "asset",
        localId: assetLocalId,
        declaredUrl: `file://${sources.videoPath}`,
        representationKind: "original-media",
        scope: "document-local",
      },
      {
        elementKind: "asset",
        localId: "r3",
        declaredUrl: `file://${sources.audioPath}`,
        representationKind: "original-media",
        scope: "document-local",
      },
      {
        elementKind: "effect",
        localId: "effect-basic-title",
        declaredUid: ".../Basic Title.moti",
        scope: "document-local",
      },
    ],
    originalSources: [
      {
        identity: sources.videoSource,
        documentLocalAssetIds: [assetLocalId],
        verification: { status: "verified-local-bytes", nativeSourceIdentity: "unverified" },
      },
      {
        identity: sources.audioSource,
        documentLocalAssetIds: ["r3"],
        verification: { status: "verified-local-bytes", nativeSourceIdentity: "unverified" },
      },
    ],
    occurrences: [
      {
        occurrenceId: "occ-opening",
        identityOrigin: "framekit-ir",
        originalSourceMediaId: sources.videoSource.mediaId,
        documentLocalAssetId: assetLocalId,
        documentLocalOrdinal: 0,
        lane: 0,
        role: "video",
        timelineRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
        sourceRange: { startTime: { value: "1", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
      },
      {
        occurrenceId: "occ-music",
        identityOrigin: "framekit-ir",
        originalSourceMediaId: sources.audioSource.mediaId,
        documentLocalAssetId: "r3",
        attachedToOccurrenceId: "occ-opening",
        lane: -1,
        role: "music",
        timelineRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
        sourceRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
      },
      {
        occurrenceId: "title-intro",
        identityOrigin: "framekit-ir",
        documentLocalEffectId: "effect-basic-title",
        attachedToOccurrenceId: "occ-opening",
        lane: 1,
        role: "title",
        titleText: "Intro",
        timelineRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "2", timescale: "1" } },
      },
    ],
  });
}

function makeBaseRequest(
  project: FramekitProjectDocument,
  sources: Awaited<ReturnType<typeof writeSampleSources>>,
  overrides: Partial<PublishInterchangeRevisionRequest> = {},
): PublishInterchangeRevisionRequest {
  const xmlBytes = Buffer.from(sampleFcpxml("1.11"), "utf8");
  return {
    revisionId: "rev-a-001",
    kind: "framekit-artifact",
    createdAt: "2026-12-01T00:05:00.000Z",
    declaredXmlVersion: "1.11",
    bytes: xmlBytes,
    project: {
      projectId: project.timeline.project.id,
      sequenceId: project.timeline.sequence.id,
      revision: structuredClone(project.timeline.revision),
      timelineDigest: timelineIrDigest(project.timeline),
    },
    manifest: makeManifest(sources, "1.11"),
    approval: {
      boundary: {
        projectIdentity: "store-verified",
        sourceBytes: "verified-local-bytes",
        briefApproval: "not-applicable",
        editDecisionPlan: "not-applicable",
        analysisEvidence: "not-applicable",
        nativeTargetIdentity: "unverified",
        nativeSourceIdentity: "unverified",
        nativeOccurrenceIdentity: "unverified",
        nativeExecutionAuthorized: false,
      },
      analysisRefs: [],
      explicitApproval: {
        kind: "manual-delivery",
        approvalDigest: sha256Prefixed("manual-delivery-approval-1"),
        approvedAt: "2026-12-01T00:04:00.000Z",
        nativeExecutionAuthorized: false,
      },
    },
    lineage: {},
    ...overrides,
  };
}

function makeBrief(videoSource: MediaSourceIdentity): CreativeBrief {
  return {
    schemaVersion: 1,
    id: "brief-926",
    version: 1,
    purpose: { kind: "specified", value: "demo" },
    audience: { kind: "specified", value: "maintainers" },
    durationSeconds: { min: 3, max: 10 },
    aspectRatio: "16:9",
    theme: "product walkthrough",
    visualDirection: "clean cuts",
    requiredContent: ["opening"],
    excludedContent: [],
    speechPolicy: { kind: "no-preference" },
    musicPolicy: { kind: "specified", value: "background" },
    captionPolicy: { kind: "specified", value: "none" },
    sourceCoverage: [
      {
        requirement: "opening",
        sourceId: videoSource.mediaId,
        sourceDigest: videoSource.sourceDigest,
        start: 1,
        end: 6,
      },
    ],
    inferences: [],
    reviewPrompts: ["Verify opening timing"],
  };
}

test("extractDeclaredFcpxmlVersion reads root fcpxml version while ignoring comments and rejects unsafe DTD or missing version", () => {
  const withComment = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!-- <fcpxml version=\"1.8\"> decoy -->",
    "<!DOCTYPE fcpxml>",
    '<fcpxml version="1.11"><resources /></fcpxml>',
  ].join("\n");
  assert.equal(extractDeclaredFcpxmlVersion(Buffer.from(withComment, "utf8")), "1.11");

  const withBomAndSingleQuotes = "\uFEFF<?xml version='1.0'?><fcpxml version='1.10'></fcpxml>";
  assert.equal(extractDeclaredFcpxmlVersion(Buffer.from(withBomAndSingleQuotes, "utf8")), "1.10");

  assert.throws(
    () => extractDeclaredFcpxmlVersion(Buffer.from('<!DOCTYPE fcpxml [<!ENTITY xxe "bad">]><fcpxml version="1.11"/>', "utf8")),
    (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_XML_INVALID",
  );
  assert.throws(
    () => extractDeclaredFcpxmlVersion(Buffer.from("<fcpxml><resources/></fcpxml>", "utf8")),
    (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_XML_INVALID",
  );
  assert.throws(
    () => extractDeclaredFcpxmlVersion(Buffer.from('<fcpxml version="1.11" version="1.10"/>', "utf8")),
    (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_XML_INVALID",
  );
});

test("create-only file store persists exact bytes, digest, manifest, identities, and supports ManagedArtifact conversion", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const projectStore = new FramekitProjectStore(join(root, "project.json"));
    await projectStore.create(project);

    const store = new FileInterchangeRevisionStore(join(root, "interchange"));
    const outputPath = join(root, "deliverables", "revision-a.fcpxml");
    const request = makeBaseRequest(project, sources, {
      outputPath,
      verification: {
        projectStore,
        verifySource: verifyLocalMediaSource,
      },
    });

    const published = await store.publish(request);
    assert.equal(published.envelope.schemaVersion, INTERCHANGE_REVISION_SCHEMA_VERSION);
    assert.equal(published.envelope.revisionId, "rev-a-001");
    assert.equal(published.envelope.artifact.declaredXmlVersion, "1.11");
    assert.equal(published.envelope.artifact.digest, sha256Prefixed(request.bytes));
    assert.equal(published.envelope.artifact.byteLength, request.bytes.byteLength);
    assert.equal(published.envelope.artifact.publishedPath, outputPath);
    assert.equal(
      published.envelope.envelopeDigest,
      computeInterchangeEnvelopeDigest(published.envelope),
    );
    assert.deepEqual(Buffer.from(published.bytes), Buffer.from(request.bytes));
    assert.deepEqual(await readFile(outputPath), Buffer.from(request.bytes));

    // Read back with full verification including published output
    const readBack = await store.read("rev-a-001", { verifyPublishedOutput: true });
    assert.deepEqual(readBack.envelope, published.envelope);
    assert.deepEqual(Buffer.from(readBack.bytes), Buffer.from(request.bytes));

    // Reuse existing ManagedArtifact port contract
    const managed = toManagedFcpxmlArtifact(readBack);
    assert.equal(managed.id, "rev-a-001");
    assert.equal(managed.format, "fcpxml");
    assert.equal(managed.path, outputPath);
    assert.equal(managed.digest, published.envelope.artifact.digest);

    // List revisions
    const summaries = await store.list();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.revisionId, "rev-a-001");
    assert.equal(summaries[0]?.artifactDigest, published.envelope.artifact.digest);

    // Create-only: duplicate revisionId is rejected without overwriting
    await assert.rejects(
      () => store.publish(request),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_REVISION_EXISTS",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects inconsistent manifests, proxy-as-original, dangling identities, and XML version mismatch", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const store = new InMemoryInterchangeRevisionStore();

    // 1. Declared XML version mismatch against exact bytes
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-version-mismatch",
        declaredXmlVersion: "1.10",
        manifest: makeManifest(sources, "1.10"),
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );

    // 2. Unsupported XML version (e.g. unverified 1.15)
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-version-115",
        declaredXmlVersion: "1.15",
        bytes: Buffer.from(sampleFcpxml("1.15"), "utf8"),
        manifest: makeManifest(sources, "1.15"),
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_XML_VERSION_UNSUPPORTED",
    );

    // 3. Proxy-media asset mapped as an original source (rejected by builder and by store)
    const proxyManifest = makeManifest(sources, "1.11");
    proxyManifest.documentLocalIds[1] = {
      ...proxyManifest.documentLocalIds[1]!,
      representationKind: "proxy-media",
    };
    assert.throws(
      () => buildInterchangeSubsetManifest({ ...proxyManifest }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-proxy-source",
        manifest: proxyManifest,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );

    // 4. Dangling occurrence reference to unknown document-local asset ID (rejected by builder and by store)
    const badOccManifest = makeManifest(sources, "1.11");
    badOccManifest.occurrences[0] = {
      ...badOccManifest.occurrences[0]!,
      documentLocalAssetId: "r999",
    };
    assert.throws(
      () => buildInterchangeSubsetManifest({ ...badOccManifest }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-dangling-local-id",
        manifest: badOccManifest,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );

    // 5. Tampered manifestDigest
    const tamperedManifest = makeManifest(sources, "1.11");
    tamperedManifest.manifestDigest = sha256Prefixed("tampered");
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-manifest-digest",
        manifest: tamperedManifest,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_EVIDENCE_TAMPERED",
    );

    // 6. Framekit-authored artifact claiming unsupported features
    const unsupportedManifest = buildInterchangeSubsetManifest({
      ...makeManifest(sources, "1.11"),
      unsupportedFeatures: ["compound-clip"],
    });
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "bad-unsupported-framekit",
        kind: "framekit-artifact",
        manifest: unsupportedManifest,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_MANIFEST_INCONSISTENT",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("consumes #404 brief, #405 edit decision plan, #860 analysisRef and rejects stale or tampered evidence", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const projectStore = new FramekitProjectStore(join(root, "project.json"));
    await projectStore.create(project);

    // #404 Creative Brief
    const briefStore = new JsonCreativeBriefStore(join(root, "brief.json"));
    const brief = makeBrief(sources.videoSource);
    const createdBrief = await briefStore.create(project.timeline.project.id, brief);
    const acceptedBriefRecord = await briefStore.accept(project.timeline.project.id, createdBrief.digest);
    assert.equal(acceptedBriefRecord.state, "accepted");

    // #860 Analysis Evidence
    const analysisArtifacts = new InMemoryAnalysisArtifactStore();
    const provider = {
      id: "audio-analyzer-v1",
      provider: "fixture",
      version: "1.0.0",
      configurationDigest: "sha256:" + "c".repeat(64),
    };
    const analysisRevision = { id: "rev-analysis-1", sequence: 1, timestamp: "2026-12-01T00:00:00.000Z" };
    const mediaUnderstanding: MediaUnderstanding = {
      mediaId: sources.videoSource.mediaId,
      source: sources.videoPath,
      sourceIdentity: sources.videoSource,
      analysisRevision,
      semantic: { subjects: [], scenes: [], environments: [], timeOfDay: [], moods: [], usableRanges: [] },
      analysis: [
        {
          capability: "audio",
          status: "analyzed",
          provenance: {
            analyzer: provider,
            source: sources.videoSource,
            ranges: [{ start: 0, end: 10 }],
          },
        },
      ],
      audio: {
        schemaVersion: 1,
        coverageProvenance: "provider",
        signalScope: "source",
        mediaId: sources.videoSource.mediaId,
        sourceIdentity: sources.videoSource,
        requestedRange: { start: 0, end: 10 },
        measuredRange: { start: 0, end: 10 },
        revision: analysisRevision,
        provider,
        integratedLufs: -18,
        truePeakDb: -2,
        silenceMs: 0,
        valid: true,
      },
    };
    const fakeIndex: SemanticMediaIndexStore = {
      save: async () => { throw new Error("unused"); },
      load: async () => structuredClone(mediaUnderstanding),
      list: async () => [structuredClone(mediaUnderstanding)],
    };
    const analysisContext = {
      kind: "audio" as const,
      source: sources.videoSource,
      provider,
      revision: structuredClone(project.timeline.revision),
      range: { start: 1, end: 6 },
    };
    const analysisRef = await pinAnalysisEvidence(fakeIndex, analysisArtifacts, analysisContext, verifyLocalMediaSource);

    // #405 Edit Decision Plan
    const planResult = await createEditDecisionPlan(
      {
        snapshot: {
          projectId: project.timeline.project.id,
          projectName: project.timeline.project.name,
          revision: structuredClone(project.timeline.revision),
          media: [
            {
              mediaId: sources.videoSource.mediaId,
              source: sources.videoPath,
              sourceDigest: sources.videoDigest,
              mediaKind: "video",
              duration: 10,
            },
          ],
          timeline: {
            id: project.timeline.sequence.id,
            name: project.timeline.sequence.name,
            duration: 5,
            durationTime: { value: "5", timescale: "1" },
            frameDuration: { value: "1", timescale: "30" },
            clips: [
              {
                id: "occ-opening",
                mediaId: sources.videoSource.mediaId,
                name: "Opening",
                start: 0,
                duration: 5,
                sourceStart: 1,
                startTime: { value: "0", timescale: "1" },
                durationTime: { value: "5", timescale: "1" },
                sourceStartTime: { value: "1", timescale: "1" },
                track: 0,
                role: "video",
              },
            ],
            storyElements: [],
            markers: [],
            captions: [],
          },
        },
        projectId: project.timeline.project.id,
        timelineId: project.timeline.sequence.id,
        revision: structuredClone(project.timeline.revision),
        occurrenceId: "occ-opening",
        brief,
        accepted: acceptedBriefRecord.accepted,
        audioRef: analysisRef,
        audioContext: analysisContext,
        caption: { style: "subtitle", maxWordsPerGroup: 4, maxCharsPerLine: 40, maxLines: 2 },
        music: {
          occurrenceId: "occ-opening",
          placement: { start: 0, end: 5, startTime: { value: "0", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
          targetLane: -1,
          capabilities: { staticMusicPreview: true, ducking: false, fades: false },
          context: { speech: "absent", audioEvidence: "available" },
        },
      },
      analysisArtifacts,
      verifyLocalMediaSource,
      briefStore,
    );
    assert.equal(planResult.status, "available");

    const store = new FileInterchangeRevisionStore(join(root, "interchange"));
    const validRequest = makeBaseRequest(project, sources, {
      revisionId: "rev-provenance-ok",
      approval: {
        boundary: {
          projectIdentity: "store-verified",
          sourceBytes: "verified-local-bytes",
          briefApproval: "store-verified",
          editDecisionPlan: "digest-verified",
          analysisEvidence: "store-verified",
          nativeTargetIdentity: "unverified",
          nativeSourceIdentity: "unverified",
          nativeOccurrenceIdentity: "unverified",
          nativeExecutionAuthorized: false,
        },
        acceptedBrief: acceptedBriefRecord.accepted,
        editDecisionPlan: {
          planDigest: planResult.plan.planDigest,
          inputDigest: planResult.plan.inputDigest,
          occurrenceId: planResult.plan.occurrenceId,
          revision: planResult.plan.revision,
          acceptedBrief: planResult.plan.acceptedBrief,
        },
        analysisRefs: [analysisRef],
      },
      verification: {
        projectStore,
        briefStore,
        editDecisionPlan: planResult.plan,
        analysis: {
          artifacts: analysisArtifacts,
          contexts: [analysisContext],
        },
        verifySource: verifyLocalMediaSource,
      },
    });

    const stored = await store.publish(validRequest);
    assert.equal(stored.envelope.approval.acceptedBrief?.digest, acceptedBriefRecord.accepted.digest);
    assert.equal(stored.envelope.approval.editDecisionPlan?.planDigest, planResult.plan.planDigest);
    assert.equal(stored.envelope.approval.analysisRefs.length, 1);

    // Tampered #405 plan fails
    const tamperedPlan = structuredClone(planResult.plan);
    tamperedPlan.warnings.push("tampered");
    await assert.rejects(
      () => store.publish({
        ...validRequest,
        revisionId: "rev-tampered-plan",
        verification: { ...validRequest.verification, editDecisionPlan: tamperedPlan },
      }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_EVIDENCE_TAMPERED",
    );

    // Stale #404 brief fails after brief is revised back to draft
    await briefStore.revise(project.timeline.project.id, acceptedBriefRecord.digest, { ...brief, theme: "revised theme" });
    await assert.rejects(
      () => store.publish({
        ...validRequest,
        revisionId: "rev-stale-brief",
      }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );

    // Stale project revision fails
    const mutatedProject = structuredClone(project);
    mutatedProject.timeline.revision = { id: "rev-proj-2", sequence: 2, timestamp: "2026-12-01T00:10:00.000Z" };
    await projectStore.save(mutatedProject, project.timeline.revision);
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-stale-project",
        verification: { projectStore, verifySource: verifyLocalMediaSource },
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );

    // Tampered source file fails
    await writeFile(sources.videoPath, "mutated-video-bytes");
    await assert.rejects(
      () => store.publish(makeBaseRequest(mutatedProject, sources, {
        revisionId: "rev-tampered-source",
        verification: { projectStore, verifySource: verifyLocalMediaSource },
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lineage and immutable selection references bind external renumbered exports to baseline A and reject collisions or tampering", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const store = new FileInterchangeRevisionStore(join(root, "interchange"));

    const revA = await store.publish(makeBaseRequest(project, sources, { revisionId: "rev-a" }));

    // Independently edited external 1.10 XML with renumbered document-local asset ID (r2 -> r9)
    const externalXmlBytes = Buffer.from(sampleFcpxml("1.10", "Opening Edited", "r9"), "utf8");
    const externalDigest = sha256Prefixed(externalXmlBytes);
    const selectionRef = buildInterchangeSelectionReference({
      targetArtifactDigest: externalDigest,
      selections: [
        {
          occurrenceId: "occ-opening",
          originalSourceMediaId: sources.videoSource.mediaId,
          originalSourceDigest: sources.videoDigest,
          documentLocalAssetId: "r9",
          documentLocalOrdinal: 0,
          sourceRange: { startTime: { value: "1", timescale: "1" }, durationTime: { value: "5", timescale: "1" } },
        },
      ],
    });
    const externalManifest = makeManifest(sources, "1.10", "r9");
    externalManifest.occurrences[0] = {
      ...externalManifest.occurrences[0]!,
      identityOrigin: "explicit-selection",
    };

    const revExt = await store.publish(makeBaseRequest(project, sources, {
      revisionId: "rev-ext-1",
      kind: "external-export",
      declaredXmlVersion: "1.10",
      bytes: externalXmlBytes,
      manifest: buildInterchangeSubsetManifest({ ...externalManifest }),
      lineage: {
        parentRevisionId: revA.envelope.revisionId,
        parentEnvelopeDigest: revA.envelope.envelopeDigest,
        parentArtifactDigest: revA.envelope.artifact.digest,
        selectionRef,
      },
    }));
    assert.equal(revExt.envelope.lineage.parentRevisionId, "rev-a");
    assert.equal(revExt.envelope.lineage.selectionRef?.selectionDigest, selectionRef.selectionDigest);

    // Reject stale parent digest in lineage
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-bad-lineage",
        kind: "external-export",
        declaredXmlVersion: "1.10",
        bytes: externalXmlBytes,
        manifest: buildInterchangeSubsetManifest({ ...externalManifest }),
        lineage: {
          parentRevisionId: revA.envelope.revisionId,
          parentEnvelopeDigest: sha256Prefixed("wrong-parent"),
          parentArtifactDigest: revA.envelope.artifact.digest,
        },
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );

    // Reject selectionRef bound to wrong artifact digest
    const mismatchedSelection = buildInterchangeSelectionReference({
      targetArtifactDigest: sha256Prefixed("different-xml-bytes"),
      selections: selectionRef.selections,
    });
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-bad-selection",
        kind: "external-export",
        declaredXmlVersion: "1.10",
        bytes: externalXmlBytes,
        manifest: buildInterchangeSubsetManifest({ ...externalManifest }),
        lineage: {
          parentRevisionId: revA.envelope.revisionId,
          parentEnvelopeDigest: revA.envelope.envelopeDigest,
          parentArtifactDigest: revA.envelope.artifact.digest,
          selectionRef: mismatchedSelection,
        },
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects output collisions onto existing files, store state, registered sources, or symlinks without overwriting", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const storeDir = join(root, "interchange");
    const store = new FileInterchangeRevisionStore(storeDir);

    // 1. Existing output file preserved untouched
    const existingOutput = join(root, "existing.fcpxml");
    await writeFile(existingOutput, "DO-NOT-OVERWRITE");
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-collide-existing",
        outputPath: existingOutput,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_OUTPUT_COLLISION",
    );
    assert.equal(await readFile(existingOutput, "utf8"), "DO-NOT-OVERWRITE");

    // 2. Output inside store directory rejected
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-collide-state",
        outputPath: join(storeDir, "escaped.fcpxml"),
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_OUTPUT_COLLISION",
    );

    // 3. Output aliasing registered original source media rejected
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-collide-source",
        outputPath: sources.videoPath,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_OUTPUT_COLLISION",
    );

    // 4. Symlink at output path rejected
    const linkTarget = join(root, "target.fcpxml");
    const symlinkOutput = join(root, "symlink-out.fcpxml");
    await symlink(linkTarget, symlinkOutput);
    await assert.rejects(
      () => store.publish(makeBaseRequest(project, sources, {
        revisionId: "rev-collide-symlink",
        outputPath: symlinkOutput,
      })),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_OUTPUT_COLLISION",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("enforces trust boundary, durability contract disclosure, and schema compatibility/migration", async () => {
  const root = await createTempDir();
  try {
    const sources = await writeSampleSources(root);
    const project = makeProjectDocument(sources);
    const store = new InMemoryInterchangeRevisionStore();

    // Durability contract explicitly disclaims physical power-loss guarantee
    assert.equal(INTERCHANGE_DURABILITY_CONTRACT.claimsPhysicalPowerLossDurability, false);
    assert.equal(INTERCHANGE_DURABILITY_CONTRACT.requiresCooperatingWriters, true);
    assert.ok(INTERCHANGE_DURABILITY_CONTRACT.testedBoundaries.length >= 4);

    // Trust boundary rejects nativeExecutionAuthorized !== false
    const badTrust = makeBaseRequest(project, sources, { revisionId: "rev-bad-trust" });
    (badTrust.approval.boundary as unknown as { nativeExecutionAuthorized: boolean }).nativeExecutionAuthorized = true;
    await assert.rejects(
      () => store.publish(badTrust),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_TRUST_BOUNDARY_VIOLATION",
    );

    // Publish valid v1 envelope, then test decode compatibility & migrations
    const published = await store.publish(makeBaseRequest(project, sources, { revisionId: "rev-compat" }));

    // Future schema version fails closed with INTERCHANGE_SCHEMA_UNSUPPORTED
    assert.throws(
      () => decodeInterchangeRevisionEnvelope({ ...published.envelope, schemaVersion: INTERCHANGE_REVISION_SCHEMA_VERSION + 1 }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_SCHEMA_UNSUPPORTED",
    );

    // Registered migration from schemaVersion 0 -> 1 succeeds and validates strictly
    const legacyV0 = { ...published.envelope, schemaVersion: 0, legacyTag: "pre-v1" };
    const migration: InterchangeEnvelopeMigration = {
      fromSchemaVersion: 0,
      toSchemaVersion: 1,
      migrate(input: unknown) {
        const { legacyTag: _ignored, ...rest } = input as Record<string, unknown>;
        return { ...rest, schemaVersion: 1 };
      },
    };
    const migrated = decodeInterchangeRevisionEnvelope(legacyV0, { migrations: [migration] });
    assert.deepEqual(migrated, published.envelope);

    // Unknown schema version without migration fails closed
    assert.throws(
      () => decodeInterchangeRevisionEnvelope(legacyV0),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_SCHEMA_UNSUPPORTED",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
