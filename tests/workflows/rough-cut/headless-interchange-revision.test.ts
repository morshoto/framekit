import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileInterchangeRevisionStore,
  FramekitProjectStore,
  InterchangeRevisionError,
  JsonCreativeBriefStore,
  buildInterchangeSelectionReference,
  buildInterchangeSubsetManifest,
  verifyLocalMediaSource,
  type CreativeBrief,
  type FramekitProjectDocument,
} from "@framekit/runtime";
import {
  buildHeadlessInterchangeManifest,
  creativeBriefProjectBinding,
  publishHeadlessFcpxmlRevision,
} from "@framekit/headless-application";
import { compileTimelineIrToFcpxml } from "../../../adapters/final-cut/typescript/src/timeline-ir-fcpxml.js";
import { verifyVersionedDelivery } from "../../../scripts/manual-delivery-inputs.js";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function sha256Prefixed(input: string | Uint8Array): string {
  return `sha256:${sha256Hex(input)}`;
}

async function createTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "framekit-headless-interchange-"));
}

async function createProjectFixture(root: string): Promise<{
  project: FramekitProjectDocument;
  projectStore: FramekitProjectStore;
  videoPath: string;
  videoDigest: string;
  audioPath: string;
  audioDigest: string;
}> {
  const videoPath = join(root, "source.mov");
  const audioPath = join(root, "bgm.wav");
  const videoBytes = Buffer.from("headless-interchange-video-bytes");
  const audioBytes = Buffer.from("headless-interchange-audio-bytes");
  await writeFile(videoPath, videoBytes);
  await writeFile(audioPath, audioBytes);
  const videoDigest = sha256Hex(videoBytes);
  const audioDigest = sha256Hex(audioBytes);

  const project: FramekitProjectDocument = {
    schemaVersion: 1,
    metadata: {
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    timeline: {
      schemaVersion: 1,
      project: { id: "proj-headless-926", name: "Delivery Demo" },
      sequence: {
        id: "seq-headless-926",
        name: "Main Cut",
        durationTime: { value: "5", timescale: "1" },
        frameDuration: { value: "1", timescale: "30" },
        occurrences: [
          {
            id: "occ-v1",
            name: "Opening",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "5", timescale: "1" },
            sourceStartTime: { value: "1", timescale: "1" },
            track: 0,
            role: "video",
            mediaId: "media-v1",
          },
          {
            id: "occ-bgm",
            name: "Music Bed",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "5", timescale: "1" },
            sourceStartTime: { value: "0", timescale: "1" },
            track: 1,
            role: "music",
            mediaId: "media-a1",
          },
        ],
        storyElements: [],
        markers: [],
        captions: [],
        titles: [
          {
            id: "title-1",
            text: "Hello Framekit",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "2", timescale: "1" },
            lane: 1,
            font: {
              family: "Helvetica",
              style: "Regular",
              postscriptName: "Helvetica",
              digest: "b".repeat(64),
            },
          },
        ],
      },
      resources: [
        {
          id: "media-v1",
          name: "source.mov",
          mediaKind: "video",
          sourceKind: "local-file",
          source: videoPath,
          sourceDigest: videoDigest,
          metadata: {
            durationTime: { value: "10", timescale: "1" },
            streams: [
              {
                kind: "video",
                width: 1920,
                height: 1080,
                frameRate: { value: "30", timescale: "1" },
                sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
              },
            ],
          },
        },
        {
          id: "media-a1",
          name: "bgm.wav",
          mediaKind: "audio",
          sourceKind: "local-file",
          source: audioPath,
          sourceDigest: audioDigest,
          metadata: {
            durationTime: { value: "10", timescale: "1" },
            streams: [
              {
                kind: "audio",
                sampleRate: 48000,
                channels: 2,
                sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
              },
            ],
          },
        },
      ],
      revision: {
        id: "rev-headless-1",
        sequence: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
      },
    },
  };

  const projectStore = new FramekitProjectStore(join(root, "project.json"));
  await projectStore.create(project);
  return { project, projectStore, videoPath, videoDigest, audioPath, audioDigest };
}

test("publishes a create-only headless FCPXML delivery revision bound to project storage and #404 accepted brief, then chains a manual round-trip external export", async () => {
  const root = await createTempDir();
  try {
    const { project, projectStore, videoPath, videoDigest, audioPath, audioDigest } = await createProjectFixture(root);

    const briefStore = new JsonCreativeBriefStore(join(root, "brief.json"));
    const brief: CreativeBrief = {
      schemaVersion: 1,
      id: "brief-headless-926",
      version: 1,
      purpose: { kind: "specified", value: "release demo" },
      audience: { kind: "specified", value: "editors" },
      durationSeconds: { min: 3, max: 10 },
      aspectRatio: "16:9",
      theme: "create-only handoff",
      visualDirection: "minimal",
      requiredContent: ["opening"],
      excludedContent: [],
      speechPolicy: { kind: "no-preference" },
      musicPolicy: { kind: "specified", value: "background" },
      captionPolicy: { kind: "specified", value: "none" },
      sourceCoverage: [
        { requirement: "opening", sourceId: "media-v1", sourceDigest: videoDigest, start: 1, end: 6 },
      ],
      inferences: [],
      reviewPrompts: ["Verify title and music"],
    };
    const persistedProject = await projectStore.load();
    const draft = await briefStore.create(persistedProject.timeline.project.id, brief);
    const binding = creativeBriefProjectBinding(persistedProject);
    const accepted = await briefStore.accept(
      project.timeline.project.id,
      draft.digest,
      async (publish) => publish(),
      binding,
    );
    assert.equal(accepted.state, "accepted");

    const interchangeStore = new FileInterchangeRevisionStore(join(root, "interchange"));
    const outputPath = join(root, "deliverables", "delivery-a.fcpxml");

    const resultA = await publishHeadlessFcpxmlRevision({
      projectStore,
      interchangeStore,
      revisionId: "delivery-a",
      expectedRevision: project.timeline.revision,
      target: {
        provider: "final-cut",
        libraryUid: "lib-disposable",
        eventUid: "event-disposable",
        projectUid: "proj-disposable",
        sequenceUid: "seq-disposable",
        materialization: "versioned",
      },
      outputPath,
      createdAt: "2026-12-01T00:05:00.000Z",
      acceptedBrief: accepted.accepted,
      briefProjectBinding: binding,
      briefStore,
      explicitApproval: {
        kind: "manual-delivery",
        approvalDigest: sha256Prefixed("user-approved-delivery-a"),
        approvedAt: "2026-12-01T00:04:00.000Z",
        nativeExecutionAuthorized: false,
      },
    });

    assert.equal(resultA.revision.envelope.artifact.declaredXmlVersion, "1.11");
    assert.equal(resultA.revision.envelope.artifact.digest, `sha256:${resultA.compiled.digest}`);
    assert.equal(resultA.managedArtifact?.path, outputPath);
    assert.equal(resultA.revision.envelope.approval.boundary.projectIdentity, "store-verified");
    assert.equal(resultA.revision.envelope.approval.boundary.sourceBytes, "verified-local-bytes");
    assert.equal(resultA.revision.envelope.approval.boundary.briefApproval, "store-verified");
    assert.equal(resultA.revision.envelope.approval.boundary.nativeExecutionAuthorized, false);
    assert.deepEqual(await readFile(outputPath), Buffer.from(resultA.revision.bytes));

    // Verify three identities are strictly distinguished in the manifest (including per-resource video format & attachments)
    const manifestA = resultA.revision.envelope.manifest;
    assert.ok(manifestA.documentLocalIds.every((id) => id.scope === "document-local"));
    assert.ok(manifestA.documentLocalIds.some((id) => id.elementKind === "format" && id.localId === `format-${resultA.compiled.resourceIds["media-v1"]}`));
    assert.equal(manifestA.originalSources.length, 2);
    assert.equal(manifestA.occurrences.length, 3);
    assert.ok(manifestA.occurrences.some((occ) => occ.occurrenceId === "occ-v1" && occ.role === "video"));
    assert.ok(manifestA.occurrences.some((occ) => occ.occurrenceId === "occ-bgm" && occ.role === "music" && occ.attachedToOccurrenceId === "occ-v1"));
    assert.ok(manifestA.occurrences.some((occ) => occ.occurrenceId === "title-1" && occ.role === "title" && occ.attachedToOccurrenceId === "occ-v1"));

    const storePath = join(root, "interchange");
    const pinnedEnvelope = resultA.revision.envelope.envelopeDigest;
    const delivery = await verifyVersionedDelivery(storePath, "delivery-a", pinnedEnvelope);
    assert.equal(delivery.offlineRevision, "PASS");
    assert.equal(delivery.nativeAcceptance, "BLOCKED");
    assert.deepEqual(delivery.nativeLimitations, ["native-title-font-availability-unverified"]);
    assert.equal(delivery.artifactDigest, resultA.revision.envelope.artifact.digest);
    assert.equal(delivery.manifestDigest, manifestA.manifestDigest);
    assert.equal(delivery.approvalDigest, sha256Prefixed("user-approved-delivery-a"));
    assert.deepEqual(delivery.project, resultA.revision.envelope.project);
    await assert.rejects(
      () => verifyVersionedDelivery(storePath, "delivery-a", sha256Prefixed("different pinned envelope")),
      /DELIVERY_REVISION_DIGEST_MISMATCH/,
    );

    const publishedBytes = await readFile(outputPath);
    await writeFile(outputPath, "different XML");
    await assert.rejects(
      () => verifyVersionedDelivery(storePath, "delivery-a", pinnedEnvelope),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_EVIDENCE_TAMPERED",
    );
    await writeFile(outputPath, publishedBytes);

    const sourceBytes = await readFile(audioPath);
    await writeFile(audioPath, "different music");
    await assert.rejects(() => verifyVersionedDelivery(storePath, "delivery-a", pinnedEnvelope), /source bytes differ/);
    await writeFile(audioPath, sourceBytes);

    // A generic store publication can be valid without satisfying the manual-delivery subset.
    const negativeStorePath = join(root, "negative-interchange");
    const negativeStore = new FileInterchangeRevisionStore(negativeStorePath);
    const reuseExisting = compileTimelineIrToFcpxml(project.timeline, {
      target: { ...resultA.compiled.target, materialization: "reuse-existing" },
    });
    const unknownSourceRanges = {
      ...resultA.compiled,
      coverage: {
        ...resultA.compiled.coverage,
        exact: resultA.compiled.coverage.exact.filter((feature) => feature !== "source-ranges"),
      },
    };
    for (const [revisionId, compiled] of [
      ["delivery-source-ranges-unverified", unknownSourceRanges],
      ["delivery-reuse-existing", reuseExisting],
    ] as const) {
      const { envelope } = await negativeStore.publish({
        revisionId,
        kind: "framekit-artifact",
        createdAt: "2026-12-01T00:06:00.000Z",
        declaredXmlVersion: compiled.version,
        bytes: Buffer.from(compiled.xml),
        project: resultA.revision.envelope.project,
        manifest: buildHeadlessInterchangeManifest(project.timeline, compiled, { sourceVerification: "verified-local-bytes" }),
        approval: resultA.revision.envelope.approval,
        lineage: {},
        outputPath: join(root, "deliverables", revisionId + ".fcpxml"),
        verification: { projectStore, briefStore, verifySource: verifyLocalMediaSource },
      });
      await assert.rejects(
        () => verifyVersionedDelivery(negativeStorePath, revisionId, envelope.envelopeDigest),
        /DELIVERY_REVISION_UNSUPPORTED/,
        revisionId,
      );
    }

    // Reject reuse-existing materialization (create-only enforcement)
    await assert.rejects(
      () => publishHeadlessFcpxmlRevision({
        projectStore,
        interchangeStore,
        revisionId: "delivery-reuse-rejected",
        expectedRevision: project.timeline.revision,
        target: {
          provider: "final-cut",
          libraryUid: "lib-disposable",
          eventUid: "event-disposable",
          projectUid: "proj-disposable",
          sequenceUid: "seq-disposable",
          materialization: "reuse-existing",
        },
        createdAt: "2026-12-01T00:06:00.000Z",
      }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_INVALID_INPUT",
    );

    // Reject stale expected revision
    await assert.rejects(
      () => publishHeadlessFcpxmlRevision({
        projectStore,
        interchangeStore,
        revisionId: "delivery-stale-rev",
        expectedRevision: { ...project.timeline.revision, sequence: 99 },
        target: {
          provider: "final-cut",
          libraryUid: "lib-disposable",
          eventUid: "event-disposable",
          projectUid: "proj-disposable",
          sequenceUid: "seq-disposable",
        },
        createdAt: "2026-12-01T00:06:00.000Z",
      }),
      (error: unknown) => error instanceof InterchangeRevisionError && error.code === "INTERCHANGE_STALE_EVIDENCE",
    );

    // Record a subsequent independently authored 1.10 manual export linked to delivery-a with renumbered IDs
    const externalXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<!DOCTYPE fcpxml>",
      '<fcpxml version="1.10">',
      "  <resources>",
      '    <format id="r1" frameDuration="1/30s" width="1920" height="1080" />',
      '    <asset id="r9" name="source.mov" start="0s" duration="10s" hasVideo="1">',
      `      <media-rep kind="original-media" src="file://${videoPath}" />`,
      "    </asset>",
      '    <asset id="r10" name="bgm.wav" start="0s" duration="10s" hasAudio="1">',
      `      <media-rep kind="original-media" src="file://${audioPath}" />`,
      "    </asset>",
      "  </resources>",
      "  <library><event name=\"E\"><project name=\"Edited\"><sequence format=\"r1\" duration=\"4s\"><spine>",
      '    <asset-clip ref="r9" name="Opening Trimmed" offset="0s" start="2s" duration="4s">',
      '      <audio ref="r10" lane="-1" offset="2s" start="0s" duration="4s" role="music" />',
      "    </asset-clip>",
      "  </spine></sequence></project></event></library>",
      "</fcpxml>\n",
    ].join("\n");
    const externalBytes = Buffer.from(externalXml, "utf8");
    const externalDigest = sha256Prefixed(externalBytes);
    const selectionRef = buildInterchangeSelectionReference({
      targetArtifactDigest: externalDigest,
      selections: [
        {
          occurrenceId: "occ-v1",
          originalSourceMediaId: "media-v1",
          originalSourceDigest: videoDigest,
          documentLocalAssetId: "r9",
          documentLocalOrdinal: 0,
          sourceRange: { startTime: { value: "2", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
        },
      ],
    });
    const externalManifest = buildInterchangeSubsetManifest({
      subsetId: "framekit-fcpxml-subset-v1",
      xmlVersion: "1.10",
      supportedFeatures: ["negative-audio-lanes", "primary-asset-clips", "rational-timing"],
      unsupportedFeatures: [],
      degradedFeatures: [],
      documentLocalIds: [
        { elementKind: "format", localId: "r1", scope: "document-local" },
        { elementKind: "asset", localId: "r9", declaredUrl: `file://${videoPath}`, representationKind: "original-media", scope: "document-local" },
        { elementKind: "asset", localId: "r10", declaredUrl: `file://${audioPath}`, representationKind: "original-media", scope: "document-local" },
      ],
      originalSources: [
        {
          identity: { mediaId: "media-v1", source: videoPath, sourceDigest: videoDigest, mediaKind: "video", duration: 10 },
          documentLocalAssetIds: ["r9"],
          verification: { status: "verified-local-bytes", nativeSourceIdentity: "unverified" },
        },
        {
          identity: { mediaId: "media-a1", source: audioPath, sourceDigest: audioDigest, mediaKind: "audio", duration: 10 },
          documentLocalAssetIds: ["r10"],
          verification: { status: "verified-local-bytes", nativeSourceIdentity: "unverified" },
        },
      ],
      occurrences: [
        {
          occurrenceId: "occ-v1",
          identityOrigin: "explicit-selection",
          originalSourceMediaId: "media-v1",
          documentLocalAssetId: "r9",
          documentLocalOrdinal: 0,
          lane: 0,
          role: "video",
          timelineRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
          sourceRange: { startTime: { value: "2", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
        },
        {
          occurrenceId: "occ-bgm",
          identityOrigin: "explicit-selection",
          originalSourceMediaId: "media-a1",
          documentLocalAssetId: "r10",
          attachedToOccurrenceId: "occ-v1",
          lane: -1,
          role: "music",
          timelineRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
          sourceRange: { startTime: { value: "0", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
        },
      ],
    });

    const externalRev = await interchangeStore.publish({
      revisionId: "external-edit-1",
      kind: "external-export",
      createdAt: "2026-12-01T00:10:00.000Z",
      declaredXmlVersion: "1.10",
      bytes: externalBytes,
      project: resultA.revision.envelope.project,
      manifest: externalManifest,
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
          kind: "manual-round-trip-selection",
          approvalDigest: selectionRef.selectionDigest,
          approvedAt: "2026-12-01T00:09:00.000Z",
          nativeExecutionAuthorized: false,
        },
      },
      lineage: {
        parentRevisionId: resultA.revision.envelope.revisionId,
        parentEnvelopeDigest: resultA.revision.envelope.envelopeDigest,
        parentArtifactDigest: resultA.revision.envelope.artifact.digest,
        selectionRef,
      },
      verification: {
        projectStore,
        verifySource: verifyLocalMediaSource,
      },
    });

    await assert.rejects(
      () => verifyVersionedDelivery(storePath, "external-edit-1", externalRev.envelope.envelopeDigest),
      /DELIVERY_REVISION_NOT_APPROVED/,
    );

    assert.equal(externalRev.envelope.lineage.parentRevisionId, "delivery-a");
    assert.equal(externalRev.envelope.manifest.occurrences[1]?.lane, -1);
    assert.equal(externalRev.envelope.manifest.occurrences[1]?.attachedToOccurrenceId, "occ-v1");
    assert.equal((await interchangeStore.list()).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function createMultiCutDeliveryFixture(
  root: string,
  options: { includeTitle?: boolean; includeMusic?: boolean } = {},
) {
  const { includeTitle = true, includeMusic = true } = options;
  const videoA = join(root, "cut-a.mov");
  const videoB = join(root, "cut-b.mov");
  const musicPath = join(root, "bgm.wav");
  const bytesA = Buffer.from("multi-cut-video-a");
  const bytesB = Buffer.from("multi-cut-video-b");
  const musicBytes = Buffer.from("multi-cut-music-bed");
  await writeFile(videoA, bytesA);
  await writeFile(videoB, bytesB);
  await writeFile(musicPath, musicBytes);
  const digestA = sha256Hex(bytesA);
  const digestB = sha256Hex(bytesB);
  const musicDigest = sha256Hex(musicBytes);

  const project: FramekitProjectDocument = {
    schemaVersion: 1,
    metadata: {
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    timeline: {
      schemaVersion: 1,
      project: { id: "proj-multicut-925", name: "Multi-Cut Delivery" },
      sequence: {
        id: "seq-multicut-925",
        name: "Multi-Cut Sequence",
        durationTime: { value: "6", timescale: "1" },
        frameDuration: { value: "1", timescale: "30" },
        occurrences: [
          {
            id: "occ-v1",
            name: "Cut 1",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "3", timescale: "1" },
            sourceStartTime: { value: "1", timescale: "1" },
            track: 0,
            role: "video",
            mediaId: "media-a",
          },
          {
            id: "occ-v2",
            name: "Cut 2",
            startTime: { value: "3", timescale: "1" },
            durationTime: { value: "3", timescale: "1" },
            sourceStartTime: { value: "2", timescale: "1" },
            track: 0,
            role: "video",
            mediaId: "media-b",
          },
          ...(includeMusic ? [{
            id: "occ-bgm",
            name: "Music Bed",
            startTime: { value: "0", timescale: "1" },
            durationTime: { value: "6", timescale: "1" },
            sourceStartTime: { value: "0", timescale: "1" },
            track: 1,
            role: "music" as const,
            mediaId: "media-bgm",
          }] : []),
        ],
        storyElements: [],
        markers: [],
        captions: [],
        titles: includeTitle ? [{
          id: "title-1",
          text: "FRAMEKIT MULTI-CUT",
          startTime: { value: "1", timescale: "1" },
          durationTime: { value: "2", timescale: "1" },
          lane: 1,
          font: {
            family: "Helvetica",
            style: "Regular",
            postscriptName: "Helvetica",
            digest: "b".repeat(64),
          },
        }] : [],
      },
      resources: [
        {
          id: "media-a",
          name: "cut-a.mov",
          mediaKind: "video",
          sourceKind: "local-file",
          source: videoA,
          sourceDigest: digestA,
          metadata: {
            durationTime: { value: "10", timescale: "1" },
            streams: [{
              kind: "video",
              width: 1920,
              height: 1080,
              frameRate: { value: "30", timescale: "1" },
              sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
            }],
          },
        },
        {
          id: "media-b",
          name: "cut-b.mov",
          mediaKind: "video",
          sourceKind: "local-file",
          source: videoB,
          sourceDigest: digestB,
          metadata: {
            durationTime: { value: "10", timescale: "1" },
            streams: [{
              kind: "video",
              width: 1920,
              height: 1080,
              frameRate: { value: "30", timescale: "1" },
              sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
            }],
          },
        },
        ...(includeMusic ? [{
          id: "media-bgm",
          name: "bgm.wav",
          mediaKind: "audio" as const,
          sourceKind: "local-file" as const,
          source: musicPath,
          sourceDigest: musicDigest,
          metadata: {
            durationTime: { value: "10", timescale: "1" },
            streams: [{
              kind: "audio" as const,
              sampleRate: 48000,
              channels: 2,
              sourceRange: { start: { value: "0", timescale: "1" }, duration: { value: "10", timescale: "1" } },
            }],
          },
        }] : []),
      ],
      revision: {
        id: "rev-multicut-1",
        sequence: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
      },
    },
  };

  const projectStore = new FramekitProjectStore(join(root, "project.json"));
  await projectStore.create(project);
  const briefStore = new JsonCreativeBriefStore(join(root, "brief.json"));
  const brief: CreativeBrief = {
    schemaVersion: 1,
    id: "brief-multicut-925",
    version: 1,
    purpose: { kind: "specified", value: "multi-cut release acceptance" },
    audience: { kind: "specified", value: "editors" },
    durationSeconds: { min: 4, max: 10 },
    aspectRatio: "16:9",
    theme: "multi-cut create-only handoff",
    visualDirection: "minimal",
    requiredContent: ["cut-1", "cut-2"],
    excludedContent: [],
    speechPolicy: { kind: "no-preference" },
    musicPolicy: { kind: "specified", value: includeMusic ? "background" : "none" },
    captionPolicy: { kind: "specified", value: "none" },
    sourceCoverage: [
      { requirement: "cut-1", sourceId: "media-a", sourceDigest: digestA, start: 1, end: 4 },
      { requirement: "cut-2", sourceId: "media-b", sourceDigest: digestB, start: 2, end: 5 },
    ],
    inferences: [],
    reviewPrompts: ["Verify cut order, title and music"],
  };
  const persistedProject = await projectStore.load();
  const draft = await briefStore.create(persistedProject.timeline.project.id, brief);
  const binding = creativeBriefProjectBinding(persistedProject);
  const accepted = await briefStore.accept(
    project.timeline.project.id,
    draft.digest,
    async (publish) => publish(),
    binding,
  );
  assert.equal(accepted.state, "accepted");
  const storePath = join(root, "interchange");
  const interchangeStore = new FileInterchangeRevisionStore(storePath);
  const outputPath = join(root, "deliverables", "multicut.fcpxml");
  const published = await publishHeadlessFcpxmlRevision({
    projectStore,
    interchangeStore,
    revisionId: "delivery-multicut",
    expectedRevision: project.timeline.revision,
    target: {
      provider: "final-cut",
      libraryUid: "lib-disposable",
      eventUid: "event-disposable",
      projectUid: "proj-disposable",
      sequenceUid: "seq-disposable",
      materialization: "versioned",
    },
    outputPath,
    createdAt: "2026-12-01T00:05:00.000Z",
    acceptedBrief: accepted.accepted,
    briefProjectBinding: binding,
    briefStore,
    explicitApproval: {
      kind: "manual-delivery",
      approvalDigest: sha256Prefixed("user-approved-multicut"),
      approvedAt: "2026-12-01T00:04:00.000Z",
      nativeExecutionAuthorized: false,
    },
  });
  return {
    storePath,
    revisionId: published.revision.envelope.revisionId,
    envelopeDigest: published.revision.envelope.envelopeDigest,
    digestA,
    digestB,
    musicDigest,
  };
}

test("multi-cut delivery verification enforces multiple ordered primary cuts, basic title, and music", async () => {
  const root = await createTempDir();
  try {
    const singleRoot = join(root, "single");
    const { project, projectStore, videoDigest } = await createProjectFixture(root);
    const briefStore = new JsonCreativeBriefStore(join(root, "brief-single.json"));
    const brief: CreativeBrief = {
      schemaVersion: 1,
      id: "brief-single-925",
      version: 1,
      purpose: { kind: "specified", value: "single-cut check" },
      audience: { kind: "specified", value: "editors" },
      durationSeconds: { min: 3, max: 10 },
      aspectRatio: "16:9",
      theme: "single-cut",
      visualDirection: "minimal",
      requiredContent: ["opening"],
      excludedContent: [],
      speechPolicy: { kind: "no-preference" },
      musicPolicy: { kind: "specified", value: "background" },
      captionPolicy: { kind: "specified", value: "none" },
      sourceCoverage: [{ requirement: "opening", sourceId: "media-v1", sourceDigest: videoDigest, start: 1, end: 6 }],
      inferences: [],
      reviewPrompts: ["Verify"],
    };
    const persisted = await projectStore.load();
    const draft = await briefStore.create(persisted.timeline.project.id, brief);
    const binding = creativeBriefProjectBinding(persisted);
    const accepted = await briefStore.accept(persisted.timeline.project.id, draft.digest, async (p) => p(), binding);
    assert.equal(accepted.state, "accepted");
    const singleStorePath = join(singleRoot, "interchange");
    const singlePublished = await publishHeadlessFcpxmlRevision({
      projectStore,
      interchangeStore: new FileInterchangeRevisionStore(singleStorePath),
      revisionId: "delivery-single",
      expectedRevision: project.timeline.revision,
      target: {
        provider: "final-cut",
        libraryUid: "lib-disposable",
        eventUid: "event-disposable",
        projectUid: "proj-disposable",
        sequenceUid: "seq-disposable",
        materialization: "versioned",
      },
      outputPath: join(singleRoot, "single.fcpxml"),
      createdAt: "2026-12-01T00:05:00.000Z",
      acceptedBrief: accepted.accepted,
      briefProjectBinding: binding,
      briefStore,
      explicitApproval: {
        kind: "manual-delivery",
        approvalDigest: sha256Prefixed("user-approved-single"),
        approvedAt: "2026-12-01T00:04:00.000Z",
        nativeExecutionAuthorized: false,
      },
    });
    await assert.rejects(
      () => verifyVersionedDelivery(
        singleStorePath,
        "delivery-single",
        singlePublished.revision.envelope.envelopeDigest,
        { requireMultiCut: true },
      ),
      /DELIVERY_REVISION_MULTI_CUT_REQUIRED/,
    );

    const multiRoot = await createTempDir();
    try {
      const multi = await createMultiCutDeliveryFixture(multiRoot);
      const report = await verifyVersionedDelivery(
        multi.storePath,
        multi.revisionId,
        multi.envelopeDigest,
        { requireMultiCut: true },
      );
      assert.equal(report.offlineRevision, "PASS");
      assert.equal(report.nativeAcceptance, "BLOCKED");
      assert.equal(report.multiCutCoverage, "PASS");
      assert.equal(report.primaryVideoCutCount, 2);
      assert.equal(report.titleCount, 1);
      assert.equal(report.musicCount, 1);
      assert.deepEqual(
        report.orderedPrimaryCuts.map((cut) => cut.occurrenceId),
        ["occ-v1", "occ-v2"],
      );
    } finally {
      await rm(multiRoot, { recursive: true, force: true });
    }

    for (const [label, opts] of [
      ["missing title", { includeTitle: false, includeMusic: true }],
      ["missing music", { includeTitle: true, includeMusic: false }],
    ] as const) {
      const incompleteRoot = await createTempDir();
      try {
        const incomplete = await createMultiCutDeliveryFixture(incompleteRoot, opts);
        await assert.rejects(
          () => verifyVersionedDelivery(
            incomplete.storePath,
            incomplete.revisionId,
            incomplete.envelopeDigest,
            { requireMultiCut: true },
          ),
          /DELIVERY_REVISION_MULTI_CUT_REQUIRED/,
          label,
        );
      } finally {
        await rm(incompleteRoot, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("versioned delivery verification compares cut order, ranges, title, and music against an independent semantic reference", async () => {
  const root = await createTempDir();
  try {
    const multi = await createMultiCutDeliveryFixture(root);
    const validReference = {
      schemaVersion: 1,
      primaryCuts: [
        {
          sourceDigest: multi.digestA,
          timelineStart: { value: "0", timescale: "1" },
          timelineDuration: { value: "3", timescale: "1" },
          sourceStart: { value: "1", timescale: "1" },
          sourceDuration: { value: "3", timescale: "1" },
        },
        {
          sourceDigest: multi.digestB,
          timelineStart: { value: "3", timescale: "1" },
          timelineDuration: { value: "3", timescale: "1" },
          sourceStart: { value: "2", timescale: "1" },
          sourceDuration: { value: "3", timescale: "1" },
        },
      ],
      titles: [
        {
          text: "FRAMEKIT MULTI-CUT",
          timelineStart: { value: "1", timescale: "1" },
          timelineDuration: { value: "2", timescale: "1" },
        },
      ],
      music: [
        {
          sourceDigest: multi.musicDigest,
          timelineStart: { value: "0", timescale: "1" },
          timelineDuration: { value: "6", timescale: "1" },
          sourceStart: { value: "0", timescale: "1" },
          sourceDuration: { value: "6", timescale: "1" },
        },
      ],
    };
    const referencePath = join(root, "reference.json");
    const referenceJson = JSON.stringify(validReference, null, 2);
    await writeFile(referencePath, referenceJson);

    const report = await verifyVersionedDelivery(
      multi.storePath,
      multi.revisionId,
      multi.envelopeDigest,
      { requireMultiCut: true, referencePath },
    );
    assert.equal(report.offlineRevision, "PASS");
    assert.equal(report.nativeAcceptance, "BLOCKED");
    assert.equal(report.multiCutCoverage, "PASS");
    assert.equal(report.referenceComparison, "PASS");
    assert.equal(report.referenceSha256, sha256Hex(referenceJson));

    // Also accept equivalent reduced/unreduced rational representations (e.g. 90/30 == 3/1).
    const scaledRef = structuredClone(validReference);
    scaledRef.primaryCuts[0]!.timelineDuration = { value: "90", timescale: "30" };
    await writeFile(referencePath, JSON.stringify(scaledRef));
    const scaledReport = await verifyVersionedDelivery(
      multi.storePath,
      multi.revisionId,
      multi.envelopeDigest,
      { requireMultiCut: true, referencePath },
    );
    assert.equal(scaledReport.referenceComparison, "PASS");

    const mismatches: Array<[string, typeof validReference]> = [
      ["swapped cut order", {
        ...structuredClone(validReference),
        primaryCuts: [
          { ...validReference.primaryCuts[1]!, timelineStart: { value: "0", timescale: "1" } },
          { ...validReference.primaryCuts[0]!, timelineStart: { value: "3", timescale: "1" } },
        ],
      }],
      ["altered sourceStart", (() => {
        const ref = structuredClone(validReference);
        ref.primaryCuts[0]!.sourceStart = { value: "0", timescale: "1" };
        return ref;
      })()],
      ["altered timelineDuration", (() => {
        const ref = structuredClone(validReference);
        ref.primaryCuts[1]!.timelineDuration = { value: "2", timescale: "1" };
        return ref;
      })()],
      ["altered title text", (() => {
        const ref = structuredClone(validReference);
        ref.titles[0]!.text = "WRONG TITLE";
        return ref;
      })()],
      ["altered music digest", (() => {
        const ref = structuredClone(validReference);
        ref.music[0]!.sourceDigest = "f".repeat(64);
        return ref;
      })()],
    ];

    for (const [label, invalid] of mismatches) {
      await writeFile(referencePath, JSON.stringify(invalid));
      await assert.rejects(
        () => verifyVersionedDelivery(
          multi.storePath,
          multi.revisionId,
          multi.envelopeDigest,
          { requireMultiCut: true, referencePath },
        ),
        /DELIVERY_REFERENCE_MISMATCH/,
        label,
      );
    }

    await writeFile(referencePath, JSON.stringify({ schemaVersion: 1, primaryCuts: [] }));
    await assert.rejects(
      () => verifyVersionedDelivery(
        multi.storePath,
        multi.revisionId,
        multi.envelopeDigest,
        { requireMultiCut: true, referencePath },
      ),
      /DELIVERY_REFERENCE_INVALID/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
