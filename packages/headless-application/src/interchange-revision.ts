import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  InterchangeRevisionError,
  buildInterchangeSubsetManifest,
  timelineIrDigest,
  toManagedFcpxmlArtifact,
  verifyLocalMediaSource,
  type AcceptedCreativeBrief,
  type AnalysisArtifactStore,
  type AnalysisEvidenceContext,
  type AnalysisRef,
  type AnalysisSourceVerifier,
  type ContextRevision,
  type CreativeBriefProjectBinding,
  type CreativeBriefStore,
  type EditDecisionPlan,
  type InterchangeApprovalProvenance,
  type InterchangeDocumentLocalId,
  type InterchangeLineageReference,
  type InterchangeOccurrenceIdentity,
  type InterchangeOriginalSourceRecord,
  type InterchangeRevisionStore,
  type InterchangeSubsetManifest,
  type InterchangeTrustBoundary,
  type ManagedArtifact,
  type ProjectStore,
  type StoredInterchangeRevision,
  type TimelineIr,
} from "@framekit/runtime";
import {
  compileTimelineIrToFcpxml,
  type TimelineIrToFcpxmlOptions,
  type TimelineIrToFcpxmlResult,
  type TimelineIrToFcpxmlTarget,
} from "@framekit/final-cut/fcpxml";

export const HEADLESS_INTERCHANGE_SUBSET_ID = "framekit-fcpxml-subset-v1" as const;

export interface BuildHeadlessInterchangeManifestOptions {
  subsetId?: string;
  sourceVerification?: "verified-local-bytes" | "caller-asserted-unverified";
}

export interface PublishHeadlessFcpxmlRevisionRequest {
  projectStore: ProjectStore;
  interchangeStore: InterchangeRevisionStore;
  revisionId: string;
  expectedRevision: ContextRevision;
  target: TimelineIrToFcpxmlTarget;
  outputPath?: string;
  createdAt?: string;
  basicTitleFont?: TimelineIrToFcpxmlOptions["basicTitleFont"];
  acceptedBrief?: AcceptedCreativeBrief;
  briefProjectBinding?: CreativeBriefProjectBinding;
  briefStore?: CreativeBriefStore;
  editDecisionPlan?: EditDecisionPlan;
  analysisRefs?: AnalysisRef[];
  analysis?: {
    artifacts: AnalysisArtifactStore;
    contexts: readonly AnalysisEvidenceContext[];
  };
  explicitApproval?: InterchangeApprovalProvenance["explicitApproval"];
  lineage?: InterchangeLineageReference;
  verifySource?: AnalysisSourceVerifier;
}

export interface PublishHeadlessFcpxmlRevisionResult {
  revision: StoredInterchangeRevision;
  compiled: TimelineIrToFcpxmlResult;
  managedArtifact?: ManagedArtifact;
}

/**
 * Derive a supported-subset manifest from a compiled Framekit Timeline IR,
 * explicitly separating document-local FCPXML IDs, original source identities,
 * and timeline occurrence identities.
 */
export function buildHeadlessInterchangeManifest(
  timeline: TimelineIr,
  compiled: TimelineIrToFcpxmlResult,
  options: BuildHeadlessInterchangeManifestOptions = {},
): InterchangeSubsetManifest {
  const sourceVerification = options.sourceVerification ?? "caller-asserted-unverified";
  const documentLocalIds: InterchangeDocumentLocalId[] = [
    { elementKind: "format", localId: "r1", scope: "document-local" },
    {
      elementKind: "event",
      localId: compiled.target.eventUid,
      declaredUid: compiled.target.eventUid,
      scope: "document-local",
    },
    {
      elementKind: "project",
      localId: compiled.destination.projectUid,
      declaredUid: compiled.destination.projectUid,
      scope: "document-local",
    },
    {
      elementKind: "sequence",
      localId: compiled.destination.sequenceUid,
      declaredUid: compiled.destination.sequenceUid,
      scope: "document-local",
    },
  ];

  if (timeline.resources.some((resource) => resource.mediaKind === "audio")) {
    documentLocalIds.push({ elementKind: "format", localId: "format-audio", scope: "document-local" });
  }
  if (timeline.sequence.titles?.length) {
    documentLocalIds.push({
      elementKind: "effect",
      localId: "effect-basic-title",
      declaredUid: ".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti",
      scope: "document-local",
    });
  }
  if (timeline.sequence.transitions?.length) {
    documentLocalIds.push({
      elementKind: "effect",
      localId: "effect-cross-dissolve",
      declaredUid: "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265",
      scope: "document-local",
    });
    documentLocalIds.push({
      elementKind: "effect",
      localId: "effect-audio-crossfade",
      declaredUid: "FFAudioTransition",
      scope: "document-local",
    });
  }

  const originalSources: InterchangeOriginalSourceRecord[] = [];
  const resourcesSorted = [...timeline.resources].sort((left, right) => left.id.localeCompare(right.id));
  for (const resource of resourcesSorted) {
    const localAssetId = compiled.resourceIds[resource.id];
    if (!localAssetId) continue;
    if (resource.sourceKind !== "local-file" || !resource.source || !resource.sourceDigest) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_MANIFEST_INCONSISTENT",
        `resource "${resource.id}" must be a digest-bound local-file source for create-only delivery`,
        { mediaId: resource.id },
      );
    }
    const declaredUrl = resource.source.startsWith("file://")
      ? new URL(resource.source).toString()
      : pathToFileURL(isAbsolute(resource.source) ? resource.source : resolve(resource.source)).toString();
    const absoluteSource = resource.source.startsWith("file://")
      ? fileURLToPath(resource.source)
      : (isAbsolute(resource.source) ? resource.source : resolve(resource.source));
    const durationTime = resource.metadata?.durationTime;
    const durationSeconds = durationTime
      ? Number(durationTime.value) / Number(durationTime.timescale)
      : undefined;

    const videoStream = resource.metadata?.streams.find((stream) => stream.kind === "video");
    if (videoStream?.width && videoStream.height && (videoStream.frameRate || resource.mediaKind === "image")) {
      documentLocalIds.push({
        elementKind: "format",
        localId: `format-${localAssetId}`,
        scope: "document-local",
      });
    }

    documentLocalIds.push({
      elementKind: "asset",
      localId: localAssetId,
      declaredUrl,
      representationKind: "original-media",
      scope: "document-local",
    });

    originalSources.push({
      identity: {
        mediaId: resource.id,
        source: absoluteSource,
        sourceDigest: resource.sourceDigest,
        ...(resource.mediaKind === "video" || resource.mediaKind === "audio" ? { mediaKind: resource.mediaKind } : {}),
        ...(durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0
          ? { duration: durationSeconds }
          : {}),
      },
      documentLocalAssetIds: [localAssetId],
      verification: {
        status: sourceVerification,
        nativeSourceIdentity: "unverified",
      },
    });
  }

  const primaryOrdered = timeline.sequence.occurrences
    .filter((occurrence) => occurrence.track === 0 && (occurrence.role === undefined || occurrence.role === "video"))
    .sort((left, right) => compareRational(left.startTime, right.startTime));
  const primaryOrdinalById = new Map<string, number>(
    primaryOrdered.map((occurrence, index) => [occurrence.id, index]),
  );

  const occurrences: InterchangeOccurrenceIdentity[] = [];
  for (const occurrence of timeline.sequence.occurrences) {
    const localAssetId = occurrence.mediaId ? compiled.resourceIds[occurrence.mediaId] : undefined;
    if (!occurrence.mediaId || !localAssetId) {
      throw new InterchangeRevisionError(
        "INTERCHANGE_MANIFEST_INCONSISTENT",
        `occurrence "${occurrence.id}" is missing a compiled document-local asset reference`,
        { occurrenceId: occurrence.id },
      );
    }
    const role = occurrence.role === "music" || occurrence.role === "audio" ? occurrence.role : "video";
    const ordinal = primaryOrdinalById.get(occurrence.id);
    const attachedToOccurrenceId = occurrence.attachedTo ?? inferMusicAttachmentTarget(occurrence, primaryOrdered);
    occurrences.push({
      occurrenceId: occurrence.id,
      identityOrigin: "framekit-ir",
      originalSourceMediaId: occurrence.mediaId,
      documentLocalAssetId: localAssetId,
      ...(ordinal !== undefined ? { documentLocalOrdinal: ordinal } : {}),
      ...(attachedToOccurrenceId !== undefined ? { attachedToOccurrenceId } : {}),
      lane: occurrence.track,
      role,
      timelineRange: {
        startTime: structuredClone(occurrence.startTime),
        durationTime: structuredClone(occurrence.durationTime),
      },
      ...(occurrence.sourceStartTime !== undefined
        ? {
            sourceRange: {
              startTime: structuredClone(occurrence.sourceStartTime),
              durationTime: structuredClone(occurrence.durationTime),
            },
          }
        : {}),
    });
  }

  for (const title of timeline.sequence.titles ?? []) {
    const titleParent = inferTitleAttachmentTarget(title, primaryOrdered);
    occurrences.push({
      occurrenceId: title.id,
      identityOrigin: "framekit-ir",
      documentLocalEffectId: "effect-basic-title",
      ...(titleParent !== undefined ? { attachedToOccurrenceId: titleParent } : {}),
      ...(title.lane !== undefined ? { lane: title.lane } : {}),
      role: "title",
      titleText: title.text,
      timelineRange: {
        startTime: structuredClone(title.startTime),
        durationTime: structuredClone(title.durationTime),
      },
    });
  }

  return buildInterchangeSubsetManifest({
    subsetId: options.subsetId ?? HEADLESS_INTERCHANGE_SUBSET_ID,
    xmlVersion: compiled.version,
    supportedFeatures: [...new Set(compiled.coverage.exact)],
    degradedFeatures: [...new Set(compiled.coverage.degraded)],
    unsupportedFeatures: [...new Set(compiled.coverage.unsupported)],
    targetDeclaration: {
      libraryUid: compiled.target.libraryUid,
      eventUid: compiled.target.eventUid,
      projectUid: compiled.destination.projectUid,
      sequenceUid: compiled.destination.sequenceUid,
      nativeTargetIdentity: "unverified",
    },
    documentLocalIds,
    originalSources,
    occurrences,
  });
}

/**
 * Compile a create-only FCPXML artifact from existing versioned project storage
 * and persist its digest-bound revision envelope without touching live Final Cut.
 */
export async function publishHeadlessFcpxmlRevision(
  request: PublishHeadlessFcpxmlRevisionRequest,
): Promise<PublishHeadlessFcpxmlRevisionResult> {
  if (request.target.materialization === "reuse-existing") {
    throw new InterchangeRevisionError(
      "INTERCHANGE_INVALID_INPUT",
      "create-only interchange delivery forbids reuse-existing target materialization",
    );
  }
  const project = await request.projectStore.load();
  const actualRevision = project.timeline.revision;
  if (
    actualRevision.id !== request.expectedRevision.id
    || actualRevision.sequence !== request.expectedRevision.sequence
    || actualRevision.timestamp !== request.expectedRevision.timestamp
  ) {
    throw new InterchangeRevisionError(
      "INTERCHANGE_STALE_EVIDENCE",
      "expected project revision does not match current ProjectStore state",
      { expectedRevision: request.expectedRevision, actualRevision },
    );
  }

  const compiled = compileTimelineIrToFcpxml(project.timeline, {
    target: { ...request.target, materialization: "versioned" },
    ...(request.basicTitleFont ? { basicTitleFont: request.basicTitleFont } : {}),
  });
  const bytes = Buffer.from(compiled.xml, "utf8");
  const verifySource = request.verifySource ?? verifyLocalMediaSource;
  const manifest = buildHeadlessInterchangeManifest(project.timeline, compiled, {
    sourceVerification: "verified-local-bytes",
  });

  const boundary: InterchangeTrustBoundary = {
    projectIdentity: "store-verified",
    sourceBytes: "verified-local-bytes",
    briefApproval: request.acceptedBrief
      ? (request.briefStore ? "store-verified" : "caller-supplied-unverified")
      : "not-applicable",
    editDecisionPlan: request.editDecisionPlan ? "digest-verified" : "not-applicable",
    analysisEvidence: request.analysisRefs?.length
      ? (request.analysis ? "store-verified" : "caller-supplied-unverified")
      : "not-applicable",
    nativeTargetIdentity: "unverified",
    nativeSourceIdentity: "unverified",
    nativeOccurrenceIdentity: "unverified",
    nativeExecutionAuthorized: false,
  };

  const revision = await request.interchangeStore.publish({
    revisionId: request.revisionId,
    kind: "framekit-artifact",
    createdAt: request.createdAt ?? new Date().toISOString(),
    declaredXmlVersion: compiled.version,
    bytes,
    project: {
      projectId: project.timeline.project.id,
      sequenceId: project.timeline.sequence.id,
      revision: structuredClone(project.timeline.revision),
      timelineDigest: timelineIrDigest(project.timeline),
    },
    manifest,
    approval: {
      boundary,
      ...(request.acceptedBrief ? { acceptedBrief: structuredClone(request.acceptedBrief) } : {}),
      ...(request.briefProjectBinding ? { briefProjectBinding: structuredClone(request.briefProjectBinding) } : {}),
      ...(request.editDecisionPlan
        ? {
            editDecisionPlan: {
              planDigest: request.editDecisionPlan.planDigest,
              inputDigest: request.editDecisionPlan.inputDigest,
              occurrenceId: request.editDecisionPlan.occurrenceId,
              revision: structuredClone(request.editDecisionPlan.revision),
              acceptedBrief: structuredClone(request.editDecisionPlan.acceptedBrief),
            },
          }
        : {}),
      analysisRefs: structuredClone(request.analysisRefs ?? []),
      ...(request.explicitApproval ? { explicitApproval: structuredClone(request.explicitApproval) } : {}),
    },
    lineage: structuredClone(request.lineage ?? {}),
    ...(request.outputPath !== undefined ? { outputPath: request.outputPath } : {}),
    verification: {
      projectStore: request.projectStore,
      ...(request.briefStore ? { briefStore: request.briefStore } : {}),
      ...(request.editDecisionPlan ? { editDecisionPlan: request.editDecisionPlan } : {}),
      ...(request.analysis ? { analysis: request.analysis } : {}),
      verifySource,
    },
  });

  return {
    revision,
    compiled,
    ...(revision.envelope.artifact.publishedPath !== undefined
      ? { managedArtifact: toManagedFcpxmlArtifact(revision) }
      : {}),
  };
}

function inferMusicAttachmentTarget(
  occurrence: TimelineIr["sequence"]["occurrences"][number],
  primaryOrdered: readonly TimelineIr["sequence"]["occurrences"][number][],
): string | undefined {
  if (occurrence.role !== "music" || occurrence.track <= 0) return undefined;
  const anchor = primaryOrdered.find((candidate) => {
    const end = addRational(candidate.startTime, candidate.durationTime);
    return compareRational(occurrence.startTime, candidate.startTime) >= 0
      && compareRational(occurrence.startTime, end) < 0;
  });
  return anchor?.id;
}

function inferTitleAttachmentTarget(
  title: NonNullable<TimelineIr["sequence"]["titles"]>[number],
  primaryOrdered: readonly TimelineIr["sequence"]["occurrences"][number][],
): string | undefined {
  const titleEnd = addRational(title.startTime, title.durationTime);
  const anchor = primaryOrdered.find((candidate) => {
    const end = addRational(candidate.startTime, candidate.durationTime);
    return compareRational(title.startTime, candidate.startTime) >= 0
      && compareRational(titleEnd, end) <= 0;
  });
  return anchor?.id;
}

function addRational(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): { value: string; timescale: string } {
  const lNum = BigInt(left.value);
  const lDen = BigInt(left.timescale);
  const rNum = BigInt(right.value);
  const rDen = BigInt(right.timescale);
  return { value: String(lNum * rDen + rNum * lDen), timescale: String(lDen * rDen) };
}

function compareRational(
  left: { value: string; timescale: string },
  right: { value: string; timescale: string },
): number {
  const delta = BigInt(left.value) * BigInt(right.timescale) - BigInt(right.value) * BigInt(left.timescale);
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}
