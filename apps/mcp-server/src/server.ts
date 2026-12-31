import { selectDelivery, reviewedDelivery, completedDelivery } from "./guided-delivery.js";
import { reviewStoryboard } from "./storyboard.js";
import { headlessOperationsSchema, rationalTimeSchema, timelineIrBindingSchema, timelineIrTextSchema } from "./timeline-input.js";
import { deliveryInput, deliveryResolver, type DeliveryOptions } from "./delivery-preference.js";
import { inspectManagedSave, inspectRecord, inspectResume, inspectionOnly, resumeReference, resumeSchema, sameStoredJob } from "./publish-resume.js";
import { deliveryGuidance, observedHandoff, PublishPreflightError, readinessGuidance, withDelivery, type DeliveryGuidance } from "./tools/delivery-guidance.js";
import { localCapabilities, step } from "./workflow-capabilities.js";
import { inspectHandoffHost, freshProjectReadiness, passiveWorkflow, recoveryBlocked } from "./fresh-project-readiness.js";
import { revisionValueSchema } from "./revision-schema.js";
import { editorialPolicy, policyFrom, groupedReview, reviewRequest, submissionGuide, observationDiagnosticsSchema, frameReviewSchema, frameReviewExamples, FrameReviews, type ReviewHost } from "./frame-review.js";
import { renderMotionSchema, reviewMotion, sourceMotionSchema } from "./motion-review.js";
import { guidedSchema, prepareGuidedCut, publishProgress } from "./guided-rough-cut.js";
import { prepareCaptionOperations } from "./caption-conflict.js";
import { HeadlessSessionEvidenceLedger } from "./headless-session-evidence.js";
import { recordPossibleNativeDispatch, recordRetainedNativeReservation, withNativeReservationGuidance } from "./tools/recovery-guidance.js";
import { registerValidatedTool } from "./tools/validated-tool.js";
import type { SessionSqliteObservationProvider } from "./headless-sessions.js";
import { McpServer } from "@modelcontextprotocol/server";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isDeepStrictEqual, types as utilTypes } from "node:util";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { z } from "zod/v4";
import {
  AgentVideoRuntime,
  canonicalSnapshotDigest,
  planVisualReview,
  pinAnalysisEvidence,
  sameAnalyzerDescriptor,
  type AnalyzerDescriptor,
  verifyLocalMediaSource,
  timelineIrDigest,
  type SemanticMediaIndexStore,
  type AnalysisArtifactStore,
  createCapabilityPreflight,
  resolveEditingIntent,
  serializeCapabilityUnavailableError,
  withCanonicalTimelineMode,
  withCapabilityFamilies,
  createTimelineIrFromProjectSnapshot,
  type CapabilityProcessMode,
  type CapabilityDescriptor,
  type CapabilityPreflight,
  type CompositeEditPreview,
  type ContextRevision,
  type EditorIdentity,
  type EditTransaction,
  type EditTarget,
  type FramekitTelemetry,
  type RuntimeCapabilities,
  analysisOutcomes,
  analysisRequirements,
  type RoughCutPlan,
  type TelemetryEditorMode,
  type TimelineFrameCapture,
  type TimelineIr,
  type TimelineIrEditOperation,
  planNarrationOverlays, planSceneExtension, resolveScenes,
} from "@framekit/runtime";
import {
  type BackgroundRenderExportProvider,
  NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE,
  NativeFinalCutMediaImportError,
  serializeFinalCutLibraryInspectionError,
  serializeNativeFinalCutMediaImportError,
  nativeMediaSearchQueryError,
  type DisposableNativeEditWorkflow,
  type FinalCutProjectPublishJobState,
  type FinalCutProjectPublishJob,
  type FinalCutProjectPublishReadiness,
  durablePublishJob,
  FinalCutProjectPublisher,
  isVerifiedPublishJob,
  FinalCutNativeAutomationAdapter,
  disabledNativeFocusContext,
  type FileCanonicalRecoveryGuard,
  type FinalCutVideoExporter,
  type NativeFinalCutEditor,
  type NativeFinalCutTransitionMatch,
  type NativeOperationSession,
  serializeNativeFinalCutPartialMutationError,
} from "@framekit/final-cut";
import {
  BACKGROUND_ARTIFACT_WORKFLOW,
  EDITING_ROUTE_EDIT_TYPES,
  EDITOR_FIRST_MCP_INSTRUCTIONS,
  HEADLESS_TIMELINE_EDIT_TYPES,
  HEADLESS_FIRST_MCP_INSTRUCTIONS,
  resolveEditingRoute,
  type EditorRoutingContext,
  type EditingRouteEditType,
  type EditingRouteOperation,
} from "./routing.js";
import { assessBuildAlignment, type BuildAlignmentReport } from "./build-alignment.js";
import {
  FRAMEKIT_BUILD_FINGERPRINT,
  FRAMEKIT_VERSION,
  FRAMEKIT_PACKAGE_COMMIT,
  FRAMEKIT_SOURCE_URL,
  type FramekitBuildFingerprint,
} from "./version.js";
import { EditingSessionRepository, type EditingSessionChangeSource } from "./headless-sessions.js";
import {
  SessionMaterializationJobs,
  type SessionMaterializationPublisher,
} from "./materialization-jobs.js";
import {
  HeadlessEditUncertainError,
  reviewedCutOperations,
  verifyReviewedCutReadback,
  compareReferenceTreatments, type ReferenceAnalyzer,
  externalEditOperations,
  externalEditPlanDigest,
  verifyExternalEditExportable,
  type HeadlessProjectWorkflow,
  type HeadlessCreativeBriefService,
  type EditorialMemoryService,
  type HeadlessRoughCutExecutionRequest,
  type HeadlessRoughCutRequest,
} from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";
import { DecisionPlanReferences } from "./decision-plan-references.js";
import type { HeadlessDecisionPlanService, HeadlessDecisionRequest } from "./headless-decision-plan.js";
import { chooseTimelineReadback } from "./readback-policy.js";
import { registerSkillTools, skillPreviewResult } from "./tools/skills/register.js";
import { instrumentMcpServerTools, resolveTelemetryEditorMode } from "./telemetry.js";

export type { SessionMaterializationPublisher } from "./materialization-jobs.js";

const builtInPublishExecute = FinalCutProjectPublisher.prototype.executePublishJob;
const builtInPublishGetJob = FinalCutProjectPublisher.prototype.getPublishJob;
const builtInPublishTrack = FinalCutProjectPublisher.prototype.trackNativeDispatch;
const builtInPublishPersist = Reflect.get(FinalCutProjectPublisher.prototype, "persistPublishJob");
const builtInNativeMethods = new Map(Reflect.ownKeys(FinalCutNativeAutomationAdapter.prototype)
  .map((key) => [key, Object.getOwnPropertyDescriptor(FinalCutNativeAutomationAdapter.prototype, key)?.value]));
const builtInMapGet = Map.prototype.get;
const builtInMapSet = Map.prototype.set;
const builtInMapHas = Map.prototype.has;

// Target identities are opaque: reject blank values without rewriting the
// caller's approval before the adapter compares it with the observed target.
const nativeImportTargetIdentity = z.string().min(1).refine((value) => value.trim().length > 0);
const nativeImportTargetSchema = z.object({
  libraryId: nativeImportTargetIdentity,
  eventId: nativeImportTargetIdentity,
  projectId: nativeImportTargetIdentity,
  sequenceId: nativeImportTargetIdentity,
  revision: nativeImportTargetIdentity,
});

const briefChoiceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("specified"), value: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("no-preference") }).strict(),
]);
const creativeBriefSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().min(1), version: z.number().int().positive(),
  purpose: briefChoiceSchema, audience: briefChoiceSchema,
  direction: z.object({
    schemaVersion: z.literal(1), intentId: z.string().min(1),
    deliveryFormat: z.string().min(1).optional(), emotionalArc: z.array(z.string().min(1)).min(1).optional(),
    scenes: z.array(z.object({
      sceneId: z.string().min(1), purpose: z.string().min(1), pacing: z.string().min(1).optional(),
      position: z.enum(["first", "last"]).optional(),
      minSeconds: z.number().finite().positive().optional(), requires: z.array(z.string().min(1)).optional(),
    }).strict()).min(1),
  }).strict().optional(),
  durationSeconds: z.object({ min: z.number().finite(), max: z.number().finite() }).strict(),
  aspectRatio: z.string().min(1), theme: z.string().min(1), visualDirection: z.string().min(1),
  requiredContent: z.array(z.string().min(1)), excludedContent: z.array(z.string().min(1)),
  speechPolicy: briefChoiceSchema, musicPolicy: briefChoiceSchema, captionPolicy: briefChoiceSchema,
  sourceCoverage: z.array(z.object({ requirement: z.string().min(1), sourceId: z.string().min(1), sourceDigest: z.string().optional(), start: z.number().finite(), end: z.number().finite() }).strict()),
  inferences: z.array(z.object({ field: z.string().min(1), value: z.string().min(1), reason: z.string().min(1), accepted: z.boolean() }).strict()),
  reviewPrompts: z.array(z.string().min(1)),
}).strict();
const briefTargetSchema = { projectId: z.string().min(1), sequenceId: z.string().min(1), expectedRevision: revisionValueSchema };
const revisionSchema = revisionValueSchema.optional();
const contextTargetSchema = z.object({
  projectId: z.string().min(1),
  sequenceId: z.string().min(1),
}).strict();
const timelineReadbackSchema = z.object({
  sessionId: z.string().min(1).optional(),
  requestedCanonical: z.boolean().optional().default(false),
  finalVerification: z.boolean().optional().default(false),
  confirmHeadedRead: z.boolean().optional(),
  expectedTarget: contextTargetSchema.optional(),
}).strict();
const contextCursorSchema = z.object({
  revision: revisionValueSchema,
  target: contextTargetSchema.optional(),
}).strict();
const headlessTimelineInputSchema = z.object({
  schemaVersion: z.literal(1),
  project: z.object({
    id: timelineIrTextSchema,
    name: timelineIrTextSchema,
    binding: timelineIrBindingSchema.optional(),
  }).strict(),
  sequence: z.object({
    id: timelineIrTextSchema,
    name: timelineIrTextSchema,
    durationTime: rationalTimeSchema,
    timecodeStart: rationalTimeSchema.optional(),
    frameGridOrigin: rationalTimeSchema.optional(),
    frameDuration: rationalTimeSchema,
    occurrences: z.array(z.unknown()),
    storyElements: z.array(z.unknown()),
    markers: z.array(z.unknown()),
    captions: z.array(z.unknown()),
    titles: z.array(z.unknown()).optional(),
    transitions: z.array(z.unknown()).optional(),
    binding: timelineIrBindingSchema.optional(),
  }).strict(),
  resources: z.array(z.unknown()),
  revision: z.object({
    id: timelineIrTextSchema,
    sequence: z.number().int().nonnegative(),
    timestamp: timelineIrTextSchema,
  }).strict(),
}).strict();
const rangeSchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().positive(),
}).refine((range) => range.end > range.start, {
  message: "end must be greater than start",
  path: ["end"],
});
const evidenceRangeSchema = z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive(),
  startTime: rationalTimeSchema.optional(), durationTime: rationalTimeSchema.optional() }).strict().refine((r) => r.end > r.start);
const evidenceSourceSchema = z.object({ mediaId: z.string().min(1), source: z.string().min(1), sourceDigest: z.string().min(1).optional(),
  mediaKind: z.enum(["video", "audio"]).optional(), duration: z.number().finite().positive().optional() }).strict();
const evidenceProviderSchema = z.object({ id: z.string().min(1), provider: z.string().min(1), version: z.string().optional(),
  model: z.string().optional(), configurationDigest: z.string().optional() }).strict();
const analysisRefSchema = z.object({ schemaVersion: z.literal(1), kind: z.enum(["speech", "vad", "audio"]), source: evidenceSourceSchema,
  provider: evidenceProviderSchema, revision: revisionValueSchema, range: evidenceRangeSchema, artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  analysisRevision: revisionValueSchema }).strict();
const boundInputs = "Copy each supplied top-level value verbatim. If the client substitutes named bindings, retain each quoted binding as the entire value, even for objects and arrays. The client must expand them before MCP validation.";
const pausePolicySchema = z.object({
    minimumGapSeconds: z.number().positive().max(60), targetPauseSeconds: z.number().positive().max(60),
    includeHesitations: z.boolean().optional(),
    protectedRanges: z.array(z.object({ start: z.number().nonnegative(), end: z.number().positive() }).strict()).max(100).optional(),
  }).strict();
const decisionPlanSchema = {
  projectId: z.string().min(1), timelineId: z.string().min(1), occurrenceId: z.string().min(1),
  revision: revisionValueSchema.describe("Use the entire inspected revision, never just its id. A client binding for revision already includes id, sequence and timestamp."),
  speechRef: analysisRefSchema.optional().describe("Include the complete pinned speech reference when supplied."),
  vadRef: analysisRefSchema.optional().describe("Include the complete pinned VAD reference when supplied."),
  audioRef: analysisRefSchema.optional().describe("Use only a pinned audio analysis reference. Omit if absent. Never substitute a speech or VAD reference."),
  pauseMarginSeconds: z.number().min(0.1).max(0.2).optional(),
  pausePolicy: pausePolicySchema.optional().describe("Shorten sentence breaks to a retained target with pinned speech, VAD and decoded sound. Protect whole pauses by sequence seconds."),
  includeFillerObservations: z.boolean().optional(),
  takeReview: z.object({
    minimumUncoveredSeconds: z.number().min(0.05).max(0.35).optional(),
    minimumCrossingSeconds: z.number().min(0.05).max(0.5).optional(),
    pacing: pausePolicySchema.optional().describe("With a selected removal, review the new pause and any extra quiet frames as one cut."),
    selection: z.object({groupId:z.string().regex(/^sha256:[a-f0-9]{64}$/),
    action:z.enum(["keep-all","reject","retain-first","retain-second","remove-filler"])}).strict().optional() })
    .strict().optional().describe("Inspect speech-evidence conflicts and compare pinned takes. Resolve missing words with headless.analysis.review-speech before selecting a removal."),
  cutRefinement: z.object({ guardFrames: z.number().int().min(1).max(30), maxAdjustmentFrames: z.number().int().min(0).max(300) })
    .strict().optional().describe("Shrink proposed removals inward using pinned word and VAD evidence. Review the changed range and obtain fresh approval."),
  agentCutProposals: z.array(z.object({ startTime: rationalTimeSchema, durationTime: rationalTimeSchema, rationale: z.string().trim().min(1).max(400), intent: z.enum(["silence", "filler", "semantic"]) }).strict().refine((value) => [value.startTime.value, value.startTime.timescale, value.durationTime.value, value.durationTime.timescale].every((part) => part.length <= 30))).max(10).optional(),
  caption: z.object({ style: z.string(), maxWordsPerGroup: z.number().int(), maxCharsPerLine: z.number().int(), maxLines: z.number().int(),
    readability: z.object({ language: z.enum(["en", "ja"]), maxCharactersPerSecond: z.number().min(1).max(100),
      minDurationSeconds: z.number().positive().max(10), minGapSeconds: z.number().min(0).max(2), retimeExisting: z.boolean().optional() })
      .strict().optional().describe("Reflow and extend cues inside the occurrence. Review group.readability.unmet before approval."),
    emphasisWordIndices: z.array(z.number().int()).optional(), wordSeparator: z.enum([" ", ""]).optional(),
    insertions: z.array(z.object({ text: z.string().min(1).max(400), sourceStartTime: rationalTimeSchema,
      sequenceStartTime: rationalTimeSchema, durationTime: rationalTimeSchema, uncertaintySeconds: z.number().finite().nonnegative(),
      reviewed: z.literal(true) }).strict()).max(100).optional()
      .describe("Reviewer-supplied missing speech with explicit source and sequence timing. Requires a pinned speechRef, a new preview and separate approval."),
    omitWordIndices: z.array(z.number().int().nonnegative()).max(500).optional(),
    wordCorrections: z.array(z.object({ wordIndex: z.number().int().nonnegative(), text: z.string().min(1).max(400) }).strict()).max(500).optional() }).strict()
    .describe("Required even for music or cut requests. Reuse the supplied caption settings unchanged. Omit absent optional fields."),
  music: z.object({ occurrenceId: z.string().min(1), music: evidenceSourceSchema.optional(), placement: evidenceRangeSchema,
    measuredGain: z.object({ targetDifferenceDb: z.number().min(6).max(30).optional() }).strict().optional()
      .describe("Estimate a static bed level from pinned VAD and decoded overlap (default 16 dB below dialogue). Explicit gainDb overrides it."),
    gainDb: z.number().finite().optional(), targetLane: z.number().int(), context: z.object({ speech: z.enum(["present", "absent", "unknown"]),
      audioEvidence: z.enum(["available", "unavailable"]) }).strict(), capabilities: z.object({ staticMusicPreview: z.boolean(), ducking: z.boolean(), fades: z.boolean() }).strict(),
    requestedDucking: z.boolean().optional(), requestedFades: z.boolean().optional() }).strict()
    .describe("Required even for caption or cut requests. Reuse the supplied music settings unchanged. Omit absent optional fields."),
};
const decisionPlanDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)
  .describe("Copy plan.planDigest unchanged. Pair it with planRef or replay all original inputs.");
const decisionCutIndexSchema = z.number().int().nonnegative().describe("Zero-based index of a reviewed cut or agent-cut in plan.decisions.");
const decisionPreviewHint = "From headless.decision.plan use projectId, planRef and planDigest plus the preview selection. Without planRef replay every original input unchanged.";
const compactHint = 'If planRef is supplied, send exactly these fields and stop: {"projectId":"<projectId>","planRef":"<planRef>","planDigest":"<planDigest>"}. Copy the actual values. Omit every field from the original planning request except projectId.';
const decisionReference = {
  projectId: decisionPlanSchema.projectId,
  planRef: z.string().min(1).describe("Single-use reference to the exact planning inputs in this session. Valid for up to ten minutes. Grants no approval."),
  planDigest: decisionPlanDigestSchema,
};
const decisionReplay = { ...decisionPlanSchema, planDigest: decisionPlanDigestSchema };
const speechReviewFields = {
  reviewed: z.literal(true).describe("Confirm review of the source audio, transcript and timing. This does not approve an edit."),
  words: z.array(z.strictObject({text:z.string().trim().min(1).max(400),start:z.number().nonnegative(),
    end:z.number().positive(),confidence:z.number().min(0).max(1)})).min(1).max(500).nullable()
    .describe("All reviewed words for this occurrence in source seconds, with reviewer confidence. Use null to return to provider words."),
};
const cutSelection = { candidateIndex: decisionCutIndexSchema };
const titleSelection = { replaceTitleIds: z.array(z.string().min(1)).max(500).optional() };
const cutPreviewSchema = z.union([z.strictObject({ ...decisionReference, ...cutSelection }), z.strictObject({ ...decisionReplay, ...cutSelection })])
  .meta({ required: ["projectId", "planDigest", "candidateIndex"], description: "With planRef, supply only projectId, planRef, planDigest and the reviewed candidateIndex." });
const musicPreviewSchema = z.union([z.strictObject(decisionReference), z.strictObject(decisionReplay)])
  .meta({ required: ["projectId", "planDigest"], description: compactHint });
const captionPreviewSchema = z.union([z.strictObject({ ...decisionReference, ...titleSelection }), z.strictObject({ ...decisionReplay, ...titleSelection })])
  .meta({ required: ["projectId", "planDigest"], description: compactHint + " For replacements also send replaceTitleIds." });
const mediaIndexQuerySchema = z.object({
  query: z.string().optional(),
  subject: z.string().optional(),
  scene: z.string().optional(),
  environment: z.string().optional(),
  timeOfDay: z.string().optional(),
  mood: z.string().optional(),
  motion: z.enum(["static", "low", "medium", "high"]).optional(),
  range: rangeSchema.optional(),
  capabilities: z.array(z.enum(["metadata", "speech", "audio", "noise", "visual"])).optional(),
});
const timelineSemanticContextQuerySchema = z.object({
  includeSpeechMappings: z.boolean().optional(),
  query: z.string().optional(),
  occurrenceIds: z.array(z.string().min(1)).optional(),
  confirmHeadedRead: z.boolean().optional(),
  expectedTarget: contextTargetSchema.optional(),
}).strict();
const reviewProject = z.string().min(1);
const roughCutPlanSchema = z.union([
  z.strictObject({
    projectId: reviewProject,
    sourceMotion: sourceMotionSchema.describe("Use frameReview positions for broad discovery. With projectId, verify motion on a registered mediaId at centerSeconds from first video PTS, radiusSeconds up to 1 and expectedRevision. Returns ordered stills and separate local playback availability."),
  }),
  z.strictObject({
    projectId: reviewProject,
    frameReview: frameReviewSchema.describe("Use indexOnly for metadata (add additionalMediaIds for multiple sources), then positions with candidateId and indexId or targetSeconds for images. Follow nextCursor as cursor or resample targetSeconds. Submit observation or observations with issued bounds and original seeks. Read decisions in submission order. Each id links a frameId to validation, decision, nextAction and relatedCandidateIds. Check mediaId, sourceDigest and revision. insufficient_context needs more evidence. Use replan for reviewed history or include batchId to resume a batch. Repeat cut constraints in policy. Inspect actionCoverage in brief order. Use contextReview for missing actions and surroundingReview for uncertain frames. On batch replay or replan with scopeMediaIds, confirm timing only after watching the entire matching sourceMotion playback. Preview reviewProposal separately before approval."),
  }),
  z.strictObject({
    projectId: reviewProject,
    visualReview: z.object({
      ...editorialPolicy.shape,
      mediaIds: z.array(z.string().min(1)).min(1).max(12),
      actions: z.array(z.string().trim().min(1)).min(1).max(12),
      selections: z.array(z.object({
        mediaId: z.string().min(1), sourceDigest: z.string().min(1), action: z.string().min(1),
        startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(),
      }).strict()).min(1).max(12).optional(),
    }).strict().describe("With projectId, rank timed visual labels on registered video using targetSeconds, optionalActions, excludedLabels and maxShots. Pass the returned plan to headless.rough-cut.preview for frames. Select source frames with an exclusive endFrame."),
  }),
  mediaIndexQuerySchema.extend({ maxShots: z.number().int().positive().optional(), projectId: reviewProject.optional() }).strict(),
]);
const durationRangeSchema = z.object({
  startSeconds: z.number().finite().nonnegative(),
  endSeconds: z.number().finite().positive(),
});
const durationPolicyInputSchema = z.object({
  requestedDurationSeconds: z.number().finite().positive(),
  footage: z.array(z.object({
    id: z.string().trim().min(1),
    durationSeconds: z.number().finite().positive(),
    usableDurationSeconds: z.number().finite().positive().optional(),
    usableRanges: z.array(durationRangeSchema).optional(),
    reusable: z.boolean().optional(),
  })),
  constraint: z.enum(["hard", "soft"]).optional(),
  permissions: z.object({
    allowReuse: z.boolean().optional(),
    allowSlowMotion: z.boolean().optional(),
    allowGeneratedAssets: z.boolean().optional(),
  }).optional(),
  actualDurationSeconds: z.number().finite().nonnegative().optional(),
});
const markerSchema = z.object({
    id: z.string().min(1),
    start: z.number().nonnegative(),
    duration: z.number().nonnegative(),
    name: z.string().min(1),
});
const maskBoundsSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  width: z.number().finite().positive().max(1),
  height: z.number().finite().positive().max(1),
}).strict().superRefine((bounds, context) => {
  if (bounds.x + bounds.width > 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["width"], message: "x plus width must fit within the frame" });
  }
  if (bounds.y + bounds.height > 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["height"], message: "y plus height must fit within the frame" });
  }
});
const maskSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("rectangle"),
    bounds: maskBoundsSchema,
    inverted: z.boolean().optional(),
  }).strict(),
  z.object({
    mode: z.literal("supplied-alpha"),
    alphaMediaId: z.string().trim().min(1),
    bounds: maskBoundsSchema.optional(),
    inverted: z.boolean().optional(),
  }).strict(),
  z.object({
    mode: z.literal("person-cutout"),
  }).strict(),
]);
const nativeMaskSchema = z.object({
  mode: z.literal("rectangle"),
  bounds: maskBoundsSchema,
}).strict();
const renameClipSchema = z.object({ type: z.literal("rename-clip"), clipId: z.string().min(1), name: z.string().min(1), baseRevision: revisionSchema });
const trimClipSchema = z.object({
    type: z.literal("trim-clip"),
    clipId: z.string().min(1),
    duration: z.number().positive(),
    durationTime: rationalTimeSchema.optional(),
    baseRevision: revisionSchema,
});
const setGainSchema = z.object({ type: z.literal("set-gain"), clipId: z.string().min(1), gainDb: z.number().finite(), baseRevision: revisionSchema });
const reduceNoiseSchema = z.object({
  type: z.literal("reduce-noise"),
  clipId: z.string().min(1),
  range: rangeSchema,
  reductionDb: z.number().finite().positive(),
  baseRevision: revisionSchema,
});
const colorCorrectionSchema = z.object({
  type: z.literal("set-color-correction"),
  clipId: z.string().min(1),
  correction: z.object({
    exposure: z.number().finite().min(-4).max(4),
    contrast: z.number().finite().min(-1).max(1),
    saturation: z.number().finite().min(-1).max(1),
    temperature: z.number().finite().min(-100).max(100),
    tint: z.number().finite().min(-100).max(100),
    preset: z.enum(["neutral", "warm", "cool", "high-contrast"]).optional(),
  }),
  baseRevision: revisionSchema,
});
const rippleDeleteSchema = z.object({
  type: z.literal("ripple-delete"),
  timelineId: z.string().min(1),
  // The editor validates this range against the active timeline and reports its actual bounds.
  range: z.object({ start: z.number().finite(), end: z.number().finite() }),
  reason: z.string().optional(),
  baseRevision: revisionSchema,
});
const addMarkerSchema = z.object({ type: z.literal("add-marker"), timelineId: z.string().min(1), marker: markerSchema, baseRevision: revisionSchema });
const roughCutImportSchema = z.object({
  type: z.literal("media.import"),
  mediaId: z.string().min(1),
  source: z.string().min(1),
  mediaKind: z.literal("video"),
  duration: z.number().positive(),
  sourceDigest: z.string().min(1),
});
const roughCutShotSchema = z.object({
  occurrenceId: z.string().min(1),
  mediaId: z.string().min(1),
  duration: z.number().positive().optional(),
});
const roughCutConstructionPlanInputSchema = {
  baseRevision: revisionValueSchema,
  imports: z.array(roughCutImportSchema).optional(),
  shots: z.array(roughCutShotSchema).min(1),
};
const editOperationSchema = z.discriminatedUnion("type", [
  renameClipSchema,
  trimClipSchema,
  setGainSchema,
  reduceNoiseSchema,
  colorCorrectionSchema,
  rippleDeleteSchema,
  addMarkerSchema,
]);
const editingPathSchema = z.enum(["headless", "headed"]).optional();
const verificationAssertionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("audio-audibility"),
    mediaId: z.string().min(1),
    minAudibleSamples: z.number().int().positive().optional(),
    maxSilenceMs: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-coverage"),
    mediaId: z.string().min(1),
    start: z.number().finite().nonnegative(),
    duration: z.number().finite().positive(),
    toleranceSeconds: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-loudness"),
    mediaId: z.string().min(1),
    targetLufs: z.number().finite(),
    toleranceDb: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-noise"),
    mediaId: z.string().min(1),
    maxNoiseFloorDb: z.number().finite(),
    minConfidence: z.number().finite().min(0).max(1).optional(),
  }),
  z.object({
    type: z.literal("color-correction"),
    clipId: z.string().min(1),
    expected: z.object({
      exposure: z.number().finite().min(-4).max(4),
      contrast: z.number().finite().min(-1).max(1),
      saturation: z.number().finite().min(-1).max(1),
      temperature: z.number().finite().min(-100).max(100),
      tint: z.number().finite().min(-100).max(100),
      preset: z.enum(["neutral", "warm", "cool", "high-contrast"]).optional(),
    }),
  }),
  z.object({
    type: z.literal("audio-source"),
    mediaId: z.string().min(1),
    sourceDigest: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("visual-content"),
    mediaId: z.string().min(1),
    label: z.string().min(1),
    labelKind: z.enum(["scene", "subject"]).optional(),
    minConfidence: z.number().finite().min(0).max(1).optional(),
  }),
  z.object({
    type: z.literal("duration"),
    target: z.literal("timeline"),
    expectedSeconds: z.number().finite().nonnegative(),
    toleranceSeconds: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("stream"),
    target: z.enum(["audio", "video"]),
    expected: z.boolean(),
  }),
  z.object({
    type: z.literal("structure"),
    requirement: z.enum(["media-present", "occurrence-present", "operation-present"]),
    mediaId: z.string().min(1).optional(),
    occurrenceId: z.string().min(1).optional(),
    operationType: z.string().min(1).optional(),
  }),
]);
const verificationPolicySchema = z.object({
  requireExpectedChange: z.boolean().optional(),
  maxTruePeakDb: z.number().finite().optional(),
  requireSpeechContinuity: z.boolean().optional(),
  targetLufs: z.number().finite().optional(),
  loudnessToleranceDb: z.number().finite().nonnegative().optional(),
  assertions: z.array(verificationAssertionSchema).optional(),
}).strict();
function mcpDiscriminatedUnion<const Options extends readonly [z.ZodObject, ...z.ZodObject[]]>(options: Options) {
  return z.discriminatedUnion("type", options);
}

function mcpUnion<const Options extends readonly [z.ZodObject, z.ZodObject, ...z.ZodObject[]]>(options: Options) {
  return z.union(options);
}

function createEditToolInputSchema<Target extends z.ZodRawShape = {}>(
  target: Target = {} as Target,
  baseRevision: z.ZodTypeAny = revisionSchema,
) {
  const options = [
    renameClipSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    trimClipSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    setGainSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    reduceNoiseSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    colorCorrectionSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    rippleDeleteSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
    addMarkerSchema.extend({ ...target, verification: verificationPolicySchema.optional(), baseRevision }).strict(),
  ] as const;
  return mcpDiscriminatedUnion(options);
}

const editToolInputSchema = createEditToolInputSchema({ path: editingPathSchema });
const artifactEditToolInputSchema = createEditToolInputSchema({
  artifactPath: z.string().trim().min(1),
}, revisionValueSchema);
const editorTimelineEditToolInputSchema = createEditToolInputSchema({
  projectId: z.string().trim().min(1),
  sequenceId: z.string().trim().min(1),
  path: editingPathSchema,
}, revisionValueSchema);

const artifactPublishInputSchema = z.object({
  artifactPath: z.string().trim().min(1),
  targetLibraryPath: z.string().trim().min(1),
  transactionId: z.string().min(1),
  confirm: z.boolean(),
  confirmVerification: z.boolean().optional(),
}).strict();
const artifactTransactionInputSchema = z.object({
  artifactPath: z.string().trim().min(1),
  transactionId: z.string().min(1),
}).strict();
const workflowOperationSchema = z.discriminatedUnion("type", [
  renameClipSchema,
  trimClipSchema,
  setGainSchema,
  reduceNoiseSchema,
  colorCorrectionSchema,
  rippleDeleteSchema,
  addMarkerSchema,
  z.object({
    type: z.literal("media.import"),
    mediaId: z.string().min(1),
    source: z.string().min(1),
    mediaKind: z.enum(["video", "audio"]),
    duration: z.number().positive(),
    sourceDigest: z.string().min(1),
  }),
  z.object({
    type: z.literal("timeline.media.add"),
    occurrenceId: z.string().min(1),
    mediaId: z.string().min(1),
    role: z.enum(["video", "music", "audio"]),
    start: z.number().nonnegative(),
    duration: z.number().positive(),
    targetLane: z.union([z.literal("primary"), z.number().int()]).optional(),
  }),
  z.object({
    type: z.literal("timeline.picture-in-picture.add"),
    occurrenceId: z.string().min(1),
    mediaId: z.string().min(1),
    attachedTo: z.string().min(1),
    start: z.number().finite().nonnegative(),
    duration: z.number().finite().positive(),
    targetLane: z.number().int().refine((lane) => lane !== 0, "PIP requires a connected non-primary lane"),
    position: z.object({ x: z.number().finite(), y: z.number().finite() }),
    scale: z.number().finite().positive(),
    crop: z.object({
      top: z.number().finite().min(0).lt(1),
      right: z.number().finite().min(0).lt(1),
      bottom: z.number().finite().min(0).lt(1),
      left: z.number().finite().min(0).lt(1),
    }).optional(),
    frame: z.object({
      style: z.literal("solid"),
      color: z.string().regex(/^#[0-9a-f]{6}$/i),
      width: z.number().finite().nonnegative(),
    }).optional(),
  }),
  z.object({
    type: z.literal("timeline.audio.fades"),
    clipId: z.string().min(1),
    fadeIn: z.number().nonnegative(),
    fadeOut: z.number().nonnegative(),
  }),
  z.object({
    type: z.literal("timeline.title.add"),
    occurrenceId: z.string().min(1),
    assetId: z.string().min(1),
    text: z.string().min(1),
    start: z.number().nonnegative(),
    duration: z.number().positive(),
    targetLane: z.number().int().refine((lane) => lane !== 0, "title requires a non-primary lane"),
  }),
  z.object({
    type: z.literal("timeline.media.move"),
    occurrenceId: z.string().min(1),
    start: z.number().nonnegative(),
    targetLane: z.union([z.literal("primary"), z.number().int()]).optional(),
  }),
  z.object({
    type: z.literal("timeline.media.replace"),
    occurrenceId: z.string().min(1),
    mediaId: z.string().min(1),
    duration: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal("timeline.media.remove"),
    occurrenceId: z.string().min(1),
  }),
  z.object({
    type: z.literal("timeline.transition.add"),
    transitionId: z.string().min(1),
    assetId: z.string().min(1),
    beforeClipId: z.string().min(1),
    afterClipId: z.string().min(1),
    duration: z.number().positive(),
  }),
  z.object({
    type: z.literal("timeline.audio.attach"),
    occurrenceId: z.string().min(1),
    targetClipId: z.string().min(1),
    mediaId: z.string().min(1),
    startOffset: z.number().nonnegative().optional(),
    duration: z.number().positive().optional(),
  }),
  z.object({
    type: z.literal("timeline.audio.mix"),
    clipId: z.string().min(1),
    gainDb: z.number().finite().optional(),
    fadeIn: z.number().nonnegative().optional(),
    fadeOut: z.number().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("timeline.mask.add"),
    occurrenceId: z.string().min(1),
    mask: maskSchema,
  }),
]);
const workflowOperationsSchema = z.array(workflowOperationSchema).min(1).superRefine((operations, context) => {
  operations.forEach((operation, index) => {
    if (operation.type === "timeline.media.add" && operation.role === "video"
      && operation.targetLane !== undefined && operation.targetLane !== "primary") {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, "targetLane"], message: "video must target the primary storyline" });
    }
    if (operation.type === "timeline.media.add" && operation.role === "music"
      && (typeof operation.targetLane !== "number" || operation.targetLane === 0)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, "targetLane"], message: "music requires an explicit non-primary lane" });
    }
    if (operation.type === "timeline.media.add" && operation.role === "audio"
      && (typeof operation.targetLane !== "number" || operation.targetLane === 0)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, "targetLane"], message: "audio requires an explicit non-primary lane" });
    }
    if (operation.type === "timeline.picture-in-picture.add"
      && operation.crop
      && (operation.crop.left + operation.crop.right >= 1 || operation.crop.top + operation.crop.bottom >= 1)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, "crop"], message: "PIP crop must leave a positive source rectangle" });
    }
    if (operation.type === "timeline.audio.mix"
      && operation.gainDb === undefined && operation.fadeIn === undefined && operation.fadeOut === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "audio mix requires a gain or fade change" });
    }
  });
});
const musicImportSchema = z.object({
  mediaId: z.string().min(1),
  source: z.string().min(1),
  duration: z.number().positive(),
  sourceDigest: z.string().min(1),
});
const musicDuckingSchema = z.object({
  enabled: z.boolean(),
  dialogueClipIds: z.array(z.string().min(1)).optional(),
  reductionDb: z.number().finite().optional(),
});
const musicAddCommonInputSchema = {
  baseRevision: revisionValueSchema,
  occurrenceId: z.string().min(1),
  duration: z.number().positive().optional(),
  targetLane: z.number().int().refine((lane) => lane !== 0, "music requires a non-primary lane"),
  gainDb: z.number().finite().optional(),
  fadeIn: z.number().nonnegative().optional(),
  fadeOut: z.number().nonnegative().optional(),
  ducking: musicDuckingSchema.optional(),
  verification: verificationPolicySchema.optional(),
};
const musicAddInputSchema = mcpUnion([
  z.object({
    ...musicAddCommonInputSchema,
    mediaId: z.string().min(1),
    placement: z.literal("append"),
  }).strict(),
  z.object({
    ...musicAddCommonInputSchema,
    import: musicImportSchema,
    placement: z.literal("append"),
  }).strict(),
  z.object({
    ...musicAddCommonInputSchema,
    mediaId: z.string().min(1),
    placement: z.literal("insert"),
    start: z.number().nonnegative(),
  }).strict(),
  z.object({
    ...musicAddCommonInputSchema,
    import: musicImportSchema,
    placement: z.literal("insert"),
    start: z.number().nonnegative(),
  }).strict(),
]);
const fillerRemovalInputSchema = {
  baseRevision: revisionValueSchema,
  range: rangeSchema,
  confidenceThreshold: z.number().finite().min(0).max(1).optional(),
  preservePauseMs: z.number().finite().nonnegative().optional(),
  targetPauseMs: z.number().finite().nonnegative().optional(),
};
const dialogueNormalizationInputSchema = {
  mediaId: z.string().min(1),
  occurrenceId: z.string().min(1),
  baseRevision: revisionValueSchema,
  targetLufs: z.number().finite(),
  toleranceDb: z.number().finite().nonnegative(),
  maxTruePeakDb: z.number().finite(),
  minGainDb: z.number().finite(),
  maxGainDb: z.number().finite(),
  minDialogueDurationSeconds: z.number().finite().nonnegative(),
};
const noiseReductionInputSchema = {
  mediaId: z.string().trim().min(1),
  occurrenceId: z.string().trim().min(1),
  baseRevision: revisionValueSchema,
  noiseThresholdDb: z.number().finite(),
  maxReductionDb: z.number().finite().positive(),
  minConfidence: z.number().finite().min(0).max(1),
};
const colorCorrectionInputSchema = {
  clipId: z.string().trim().min(1),
  baseRevision: revisionValueSchema,
  preset: z.enum(["neutral", "warm", "cool", "high-contrast"]).optional(),
  exposure: z.number().finite().min(-4).max(4).optional(),
  contrast: z.number().finite().min(-1).max(1).optional(),
  saturation: z.number().finite().min(-1).max(1).optional(),
  temperature: z.number().finite().min(-100).max(100).optional(),
  tint: z.number().finite().min(-100).max(100).optional(),
};
const nativeEditSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rename-selected-clip"), name: z.string().min(1) }),
  z.object({ type: z.literal("trim-selected-clip-to-playhead"), edge: z.enum(["start", "end"]) }),
  z.object({ type: z.literal("set-selected-clip-gain"), gainDb: z.number().finite() }),
  z.object({ type: z.literal("add-marker-at-playhead"), name: z.string().min(1), duration: z.number().nonnegative().optional() }),
]);
const disposableNativePreviewSchema = {
  clipId: z.string().min(1),
  name: z.string().min(1),
  baseRevision: revisionValueSchema.optional(),
};
const nativeTitlePreviewSchema = {
  assetId: z.string().min(1),
  text: z.string().trim().min(1),
  start: rationalTimeSchema.optional(),
  duration: rationalTimeSchema,
};
const nativeTransitionPreviewSchema = {
  assetId: z.string().min(1),
  beforeOccurrenceHandle: z.string().min(1),
  afterOccurrenceHandle: z.string().min(1),
  duration: rationalTimeSchema,
};
const nativePictureInPicturePreviewSchema = {
  mediaHandle: z.string().min(1),
  anchorOccurrenceHandle: z.string().min(1),
  start: rationalTimeSchema,
  duration: rationalTimeSchema,
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  scale: z.number().finite().positive(),
  crop: z.object({
    top: z.number().finite().min(0).lt(1),
    right: z.number().finite().min(0).lt(1),
    bottom: z.number().finite().min(0).lt(1),
    left: z.number().finite().min(0).lt(1),
  }).optional(),
  frame: z.object({
    style: z.literal("solid"),
    color: z.string().regex(/^#[0-9a-f]{6}$/i),
    width: z.number().finite().nonnegative(),
  }).optional(),
};
const nativeMaskPreviewSchema = {
  occurrenceHandle: z.string().trim().min(1),
  mask: nativeMaskSchema,
};
const timelineMaskInputSchema = {
  projectId: z.string().trim().min(1),
  sequenceId: z.string().trim().min(1),
  baseRevision: revisionValueSchema,
  occurrenceId: z.string().trim().min(1),
  mask: maskSchema,
  verification: verificationPolicySchema.optional(),
};
const exportAssertionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("audio-audibility"),
    minAudibleSamples: z.number().int().positive().optional(),
    maxSilenceMs: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-coverage"),
    expectedSeconds: z.number().finite().positive(),
    toleranceSeconds: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-loudness"),
    targetLufs: z.number().finite(),
    toleranceDb: z.number().finite().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("audio-source"),
    sourceDigest: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("visual-content"),
    label: z.string().min(1),
    labelKind: z.enum(["scene", "subject"]).optional(),
    minConfidence: z.number().finite().min(0).max(1).optional(),
  }),
  z.object({
    type: z.literal("stream"),
    target: z.enum(["audio", "video"]),
    expected: z.boolean(),
  }),
]);
const exportExpectationSchema = z.object({
  durationSeconds: z.number().positive().optional(),
  durationToleranceSeconds: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  frameRate: z.number().positive().optional(),
  frameRateTolerance: z.number().nonnegative().optional(),
  hasAudio: z.boolean().optional(),
  assertions: z.array(exportAssertionSchema).optional(),
}).optional();
const exportTransactionSchema = z.string().trim().min(1).optional();
const nativeEditToolInputSchema = z.object({
  type: z.enum([
    "rename-selected-clip",
    "trim-selected-clip-to-playhead",
    "set-selected-clip-gain",
    "add-marker-at-playhead",
  ]),
  name: z.string().min(1).optional(),
  edge: z.enum(["start", "end"]).optional(),
  gainDb: z.number().finite().optional(),
  duration: z.number().nonnegative().optional(),
}).strict();
const nativeOperationSessionSubmitSchema = z.object({
  operation: z.literal("disposable.rename-clip"),
  previewToken: z.string().trim().min(1),
  projectId: z.string().trim().min(1),
  sequenceId: z.string().trim().min(1),
  targetIdentity: z.string().trim().min(1),
  baseRevision: revisionValueSchema,
  idempotencyKey: z.string().trim().min(1),
}).strict();
const nativeOperationSessionJobSchema = {
  jobId: z.string().trim().min(1),
};

function jsonResult(value: unknown) {
  return withNativeReservationGuidance({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  }, value);
}

async function sessionResult(action: () => Promise<unknown>) {
  try {
    return jsonResult(await action());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: JSON.stringify({ code: message.split(":", 1)[0] || "SESSION_ERROR", message,
          ...(error instanceof HeadlessEditUncertainError ? { recovery: error.recovery } : {}) }),
      }],
    };
  }
}

function capabilityErrorResult(operation: string, capabilityName: string, capability: CapabilityDescriptor) {
  return {
    isError: true,
    content: [{
      type: "text" as const,
      text: JSON.stringify({
        code: "CAPABILITY_UNAVAILABLE",
        message: `${operation} requires ${capabilityName}`,
        operation,
        capability: capabilityName,
        available: false,
        backend: capability.backend,
        guarantee: capability.guarantee,
        unavailableReason: capability.unavailableReason,
      }),
    }],
  };
}

function nativeMediaImportErrorResult(error: unknown) {
  const serialized = serializeNativeFinalCutMediaImportError(error);
  if (serialized) {
    return withNativeReservationGuidance({
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(serialized) }],
    }, error);
  }
  if (!isDirectoryMediaImportError(error)) throw error;
  return {
    isError: true,
    content: [{
      type: "text" as const,
      text: JSON.stringify({
        code: error.code,
        message: error.message,
        guidance: error.guidance,
      }),
    }],
  };
}

async function nativeMutationResult(action: () => Promise<unknown>) {
  try {
    return jsonResult(await action());
  } catch (error) {
    const serialized = serializeNativeFinalCutPartialMutationError(error);
    if (!serialized) throw error;
    return withNativeReservationGuidance({
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(serialized) }],
    }, error);
  }
}

function capabilityUnavailableErrorResult(error: unknown) {
  const serialized = serializeCapabilityUnavailableError(error);
  if (!serialized) throw error;
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(serialized) }],
  };
}

function isDirectoryMediaImportError(error: unknown): error is Error & {
  code: typeof NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE;
  guidance: { previewTool: string; executeTool: string };
} {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  const guidance = value.guidance;
  return value.code === NATIVE_MEDIA_IMPORT_DIRECTORY_ERROR_CODE
    && Boolean(guidance)
    && typeof guidance === "object"
    && typeof (guidance as Record<string, unknown>).previewTool === "string"
    && typeof (guidance as Record<string, unknown>).executeTool === "string";
}

function normalizeConnectionStatus(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const status = value as Record<string, unknown>;
  if (!isRuntimeCapabilities(status.capabilities)) return value;
  const identity = status.identity && typeof status.identity === "object"
    ? status.identity as { backend?: unknown }
    : undefined;
  const backend = typeof identity?.backend === "string" ? identity.backend : undefined;
  return {
    ...status,
    capabilities: withCanonicalTimelineMode(withCapabilityFamilies(status.capabilities, {
      ...(backend ? { backend, connectionBackend: backend } : {}),
      connection: status.state === "ready",
    })),
  };
}

function nativeMediaIntentCapabilities(nativeEditor?: NativeFinalCutEditor): Record<string, boolean> {
  const capabilities = nativeEditor?.capabilities();
  return {
    "native.mediaImport": Boolean(capabilities?.mediaImport),
    "native.mediaSelection": Boolean(capabilities?.mediaSelection),
    "native.mediaAppendSelected": Boolean(capabilities?.mediaAppendSelected),
    "native.mediaAppend": Boolean(capabilities?.mediaAppend),
    "native.mediaInsert": Boolean(capabilities?.mediaInsert),
  };
}

function isRuntimeCapabilities(value: unknown): value is RuntimeCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const capabilities = value as Record<string, unknown>;
  return isRecord(capabilities.editor) && isRecord(capabilities.analyzers);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function frameResult(value: TimelineFrameCapture) {
  const { data, mimeType, ...imageMetadata } = value.image;
  return {
    content: [
      { type: "image" as const, data, mimeType },
      {
        type: "text" as const,
        text: JSON.stringify({
          ...value,
          image: { mimeType, ...imageMetadata },
        }),
      },
    ],
  };
}

export interface McpConnectionStatus {
  state: string;
  lastError?: { code: string; message: string };
  editorDetected?: boolean;
  extensionInstalled?: boolean;
  socketPath?: string | null;
  identity?: EditorIdentity;
  capabilities?: unknown;
  preflight?: McpCapabilityPreflight;
  nativeHandoffReadiness?: NativeHandoffReadiness;
}

export interface McpCapabilityPreflight extends CapabilityPreflight {
  fingerprint: FramekitBuildFingerprint;
  buildAlignment: BuildAlignmentReport;
  nativeHandoffReadiness: NativeHandoffReadiness;
}

export interface NativeHandoffReadiness {
  deliveryGuidance?: DeliveryGuidance;
  status: "ready" | "blocked" | "verified";
  reasons: Array<{ code: string; message: string }>;
  targetBinding: { available: boolean; guarantee: "native-readback" | "none" };
  buildAlignment: BuildAlignmentReport;
  publish?: { jobId: string; state: FinalCutProjectPublishJobState };
  createdTarget?: {
    kind: "editor.project";
    projectId: string;
    sequenceId: string;
    libraryId?: string;
    eventId?: string;
    libraryPath?: string;
    projectName: string;
    sequenceName?: string;
  };
}

export interface McpServerOptions extends DeliveryOptions {
  inspectPublishRecord?: (jobId: string) => Promise<FinalCutProjectPublishJob>;
  inspectHost?: () => Promise<"running" | "stopped" | "unknown">;
  launchHost?: () => Promise<void>;
  inspectConsole?: () => Promise<"locked" | "unlocked" | "unknown">;
  processMode?: CapabilityProcessMode;
  connectionStatus?: () => McpConnectionStatus | undefined | Promise<McpConnectionStatus | undefined>;
  nativeEditor?: NativeFinalCutEditor;
  disposableNative?: Pick<DisposableNativeEditWorkflow, "preview" | "execute" | "undo">;
  nativeOperationSession?: Pick<NativeOperationSession, "submit" | "status" | "retry" | "cancel">;
  projectPublisher?: FinalCutProjectPublisher;
  /** Explicit production read-only preflight. Never invoke arbitrary publisher methods before reservation. */
  publishPreflight?: (jobId: string) => Promise<void>;
  canonicalRecovery?: Pick<FileCanonicalRecoveryGuard, "inspectVersioned" | "inspectNativeReservation" | "assertClear" | "beginNative"> & Partial<Pick<FileCanonicalRecoveryGuard, "inspectNativeRecoveryEvidence">>;
  videoExporter?: FinalCutVideoExporter;
  backgroundRenderer?: BackgroundRenderExportProvider;
  buildFingerprint?: FramekitBuildFingerprint;
  requireBuildAlignment?: boolean;
  validationCommit?: string;
  sessionDirectory?: string;
  sessionChangeSource?: EditingSessionChangeSource;
  sqliteObservationProvider?: SessionSqliteObservationProvider;
  materializationDirectory?: string;
  sessionMaterializationPublisher?: SessionMaterializationPublisher;
  headlessProjects?: HeadlessProjectWorkflow;
  runtimeInfo?: {
    renderer: { id: string; version: string };
    localSampling: "configured" | "unavailable";
    providers: Record<string, { status: string; version: string }>;
  };
  analyzeReferenceStyle?: ReferenceAnalyzer;
  frameReview?: ReviewHost;
  decodeMotion?: Parameters<typeof reviewMotion>[2];
  headlessBriefs?: HeadlessCreativeBriefService;
  editorialMemory?: EditorialMemoryService;
  headlessDecisionPlans?: HeadlessDecisionPlanService;
  analysisEvidence?: { index: SemanticMediaIndexStore; artifacts: AnalysisArtifactStore;
    currentProvider(kind: "speech" | "vad" | "audio"): AnalyzerDescriptor | undefined | Promise<AnalyzerDescriptor | undefined> };
  telemetry?: FramekitTelemetry;
  editorMode?: TelemetryEditorMode;
}

export function createMcpServer(runtime: AgentVideoRuntime, options: McpServerOptions = {}): McpServer {
  const sessionEvidence = new HeadlessSessionEvidenceLedger();
  // Inspect only inert descriptors before wrapping. Unknown providers remain
  // guarded rather than being executed to determine whether dispatch is safe.
  const builtinImportUnavailable = isBuiltinImportObservationUnavailable(options.nativeEditor);
  runtime.registerBuiltinSkills();
  if (options.requireBuildAlignment) {
    const assertAlignment = () => assertRequiredBuildAlignment(runtime, options);
    options = {
      ...options,
      ...(options.nativeEditor
        ? { nativeEditor: withBuildAlignmentGuard(options.nativeEditor, assertAlignment, ["capabilities"]) }
        : {}),
      ...(options.disposableNative
        ? { disposableNative: withBuildAlignmentGuard(options.disposableNative, assertAlignment) }
        : {}),
      ...(options.nativeOperationSession
        ? { nativeOperationSession: withBuildAlignmentGuard(options.nativeOperationSession, assertAlignment) }
        : {}),
      ...(options.videoExporter
        ? { videoExporter: withBuildAlignmentGuard(options.videoExporter, assertAlignment, ["isAvailable"]) }
        : {}),
    };
  }
  let verifyOwned: ReturnType<typeof withPublishRecoveryGuard<FinalCutProjectPublisher>>["verifyOwned"] | undefined;
  const publishRouteIsGuarded = Boolean(options.canonicalRecovery && options.projectPublisher);
  if (options.canonicalRecovery) {
    const recovery = options.canonicalRecovery;
    options = {
      ...options,
      ...(options.nativeEditor
        ? { nativeEditor: withRecoveryCheckpointGuard(options.nativeEditor, recovery, ["capabilities", "inspect"], [
            "edit", "undo", "executeBlade", "executeMask", "executeTitleAdd", "executeTransitionAdd",
            "executeAppendMedia", "executeAppendSelectedMedia", "executeInsertMedia", "executeDeleteRange",
            "executeTrimToDuration", "executePictureInPicture", "importMedia", "executeImportMediaDirectory",
            "focusTimeline", "selectMedia", "selectOccurrence", "selectCanonicalOccurrence", "targetMedia",
            "searchMedia", "searchMediaForCanonicalTarget", "searchTitles", "searchTransitions", "locateOccurrence", "locateOccurrenceForCanonicalTarget",
            "previewBlade", "previewMask", "previewDeleteRange", "previewTrimToDuration", "previewAppendMedia",
            "previewAppendSelectedMedia", "previewInsertMedia", "previewTitleAdd", "previewPictureInPicture", "previewTransitionAdd",
          ]) }
        : {}),
      ...(options.disposableNative
        ? { disposableNative: withRecoveryCheckpointGuard(options.disposableNative, recovery, [], ["preview", "execute", "undo"], "disposable") }
        : {}),
      ...(options.nativeOperationSession
        ? { nativeOperationSession: withRecoveryCheckpointGuard(options.nativeOperationSession, recovery, ["status", "cancel"]) }
        : {}),
    };
    if (options.projectPublisher) {
      const guarded = withPublishRecoveryGuard(options.projectPublisher, recovery, async (publisher, property) => {
        const available = publisher.isAvailable();
        if (property === "publishNewProject" && !available) {
          throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH, native writes, live project verification, and a target-binding provider");
        }
        if (available && requiresHeadedPublishingRoute(publisher)) await requireEditingRoute(runtime, options, "timeline.publish.new-project");
      }, options.publishPreflight);
      options = { ...options, projectPublisher: guarded.publisher };
      verifyOwned = guarded.verifyOwned;
    }
  }
  // Check the loaded bridge before acquiring a native dispatch reservation.
  // A stale extension must leave the approved job resumable after a restart.
  if (options.projectPublisher && (options.requireBuildAlignment || requiresLivePublishAlignment(options))) {
    options = {
      ...options,
      projectPublisher: withBuildAlignmentGuard(
        options.projectPublisher,
        () => assertRequiredBuildAlignment(runtime, options),
        ["isAvailable", "inspectReadiness", "executionMode", "getPublishJob", "loadPublishJob"],
      ),
    };
  }
  const instructions = options.headlessProjects
      ? HEADLESS_FIRST_MCP_INSTRUCTIONS + (options.processMode === "headless"
        ? "\nThis server runs in headless mode. Native editing is unavailable even when editor.native tools appear in tools/list." : "")
      : EDITOR_FIRST_MCP_INSTRUCTIONS;
  const server = new McpServer(
    { name: "framekit", version: FRAMEKIT_VERSION, websiteUrl: FRAMEKIT_SOURCE_URL },
    { instructions: FRAMEKIT_SOURCE_URL
      ? `${instructions}\nFramekit source code: ${FRAMEKIT_SOURCE_URL}`
      : instructions },
  );
  const telemetryEditorMode = options.editorMode ?? resolveTelemetryEditorMode({
    hasNativeEditor: Boolean(options.nativeEditor),
    hasHeadlessProjects: Boolean(options.headlessProjects),
  });
  instrumentMcpServerTools(server, options.telemetry, telemetryEditorMode);
  const nativeTransitionAssets = new Map<string, NativeFinalCutTransitionMatch>();
  const sessions = options.sessionDirectory
    ? new EditingSessionRepository(options.sessionDirectory, options.sessionChangeSource)
    : undefined;
  const materializations = sessions && options.materializationDirectory
    ? new SessionMaterializationJobs(options.materializationDirectory, sessions, options.sessionMaterializationPublisher, options.canonicalRecovery)
    : undefined;

  const requireSessions = (): EditingSessionRepository => {
    if (!sessions) throw new Error("SESSION_STORAGE_UNAVAILABLE: configure a session directory");
    return sessions;
  };
  const requireMaterializations = (): SessionMaterializationJobs => {
    if (!materializations) throw new Error("MATERIALIZATION_STORAGE_UNAVAILABLE: configure a materialization directory");
    return materializations;
  };
  const requireHeadlessProjects = (): HeadlessProjectWorkflow => {
    if (!options.headlessProjects) throw new Error("HEADLESS_PROJECT_UNAVAILABLE: headless project storage is not configured");
    return options.headlessProjects;
  };

  const requireHeadlessBriefs = (): HeadlessCreativeBriefService => {
    if (!options.headlessBriefs) throw new Error("BRIEF_STORAGE_UNAVAILABLE: headless brief storage is not configured");
    return options.headlessBriefs;
  };

  const samePreviewBase = (left: TimelineIr, right: TimelineIr) => left.revision.id === right.revision.id
    && left.revision.sequence === right.revision.sequence && left.revision.timestamp === right.revision.timestamp
    && timelineIrDigest(left) === timelineIrDigest(right);

  const trackApprovedEdit = async (projectId: string, sequenceId: string,
    edit: Awaited<ReturnType<HeadlessProjectWorkflow["executeApprovedEdit"]>>,
    kind: "approved-edit" | "approved-decision", planDigest?: string) => {
    if (!sessionEvidence.hasTarget(projectId, sequenceId)) return;
    try {
      const observed = await requireHeadlessProjects().open(projectId);
      if (!isDeepStrictEqual(observed.timeline, edit.after.timeline)) { sessionEvidence.invalidate(projectId, sequenceId); return; }
      sessionEvidence.recordEdit(projectId, sequenceId, { ...edit, after: { ...edit.after, timeline: observed.timeline } }, kind, planDigest);
    } catch { sessionEvidence.invalidate(projectId, sequenceId); }
  };

  const prepareSessionReadback = async (sessionId: string, requestedCanonical: boolean, finalVerification: boolean) => {
    const stored = await requireSessions().inspect(sessionId);
    const decision = chooseTimelineReadback({
      hasCanonicalBase: true,
      requestedCanonical,
      finalVerification,
      sessionState: stored.document.state,
      ...(stored.document.observation ? {
        fastObservation: {
          available: true,
          coverageComplete: stored.document.observation.coverageComplete,
          status: "possibly-stale" as const,
        },
      } : {}),
    });
    return { stored, decision };
  };

  const canonicalResyncSession = async (sessionId: string, providerId?: string) => {
    if (providerId && providerId !== "final-cut") {
      throw new Error(`SESSION_PROVIDER_MISMATCH: canonical Final Cut resync cannot replace provider ${providerId}`);
    }
    const snapshot = await runtime.inspectProject();
    const timeline = createTimelineIrFromProjectSnapshot(snapshot, { id: "final-cut" });
    const session = await requireSessions().reconcile(sessionId, { id: "final-cut" }, timeline);
    return { snapshot, session };
  };

  const sessionOperationSchema = z.array(z.unknown());

  registerValidatedTool(server, "session.create", {
    description: "Create and atomically persist a provider-neutral editing session without mutating Final Cut.",
    inputSchema: {
      sessionId: z.string().min(1).optional(),
      provider: z.object({ id: z.string().min(1), version: z.string().min(1).optional() }).optional(),
      base: z.unknown().optional(),
    },
  }, async ({ sessionId, provider, base }) => sessionResult(async () => requireSessions().create({
    ...(sessionId ? { sessionId } : {}),
    ...(provider ? { provider } : {}),
    base: base as TimelineIr,
  })));

  registerValidatedTool(server, "session.inspect", {
    description: "Inspect a persisted editing session and its exact base and desired Timeline IR.",
    inputSchema: { sessionId: z.string().min(1) },
  }, async ({ sessionId }) => sessionResult(async () => requireSessions().inspect(sessionId)));

  registerValidatedTool(server, "session.edit.preview", {
    description: "Preview provider-neutral session edits without persisting or mutating Final Cut.",
    inputSchema: {
      sessionId: z.string().min(1),
      expectedRevision: revisionValueSchema.optional(),
      operations: sessionOperationSchema,
    },
  }, async ({ sessionId, expectedRevision, operations }) => sessionResult(async () => requireSessions().preview(
    sessionId,
    operations as TimelineIrEditOperation[],
    expectedRevision,
  )));

  registerValidatedTool(server, "session.edit.execute", {
    description: "Apply edits only to a persisted session's desired Timeline IR.",
    inputSchema: {
      sessionId: z.string().min(1),
      expectedRevision: revisionValueSchema.optional(),
      operations: sessionOperationSchema,
    },
  }, async ({ sessionId, expectedRevision, operations }) => sessionResult(async () => requireSessions().execute(
    sessionId,
    operations as TimelineIrEditOperation[],
    expectedRevision,
  )));

  registerValidatedTool(server, "session.status", {
    description: "Read editing-session readiness, provider binding, and revisions.",
    inputSchema: { sessionId: z.string().min(1) },
  }, async ({ sessionId }) => sessionResult(async () => requireSessions().status(sessionId)));

  registerValidatedTool(server, "session.reconcile", {
    description: "Reconcile a fresh provider Timeline IR with the session base and desired state.",
    inputSchema: {
      sessionId: z.string().min(1),
      provider: z.object({ id: z.string().min(1), version: z.string().min(1).optional() }),
      providerState: z.unknown().optional(),
    },
  }, async ({ sessionId, provider, providerState }) => sessionResult(async () => requireSessions().reconcile(
    sessionId,
    provider,
    providerState as TimelineIr,
  )));

  registerValidatedTool(server, "session.observe", {
    description: "Bind read-only non-canonical Final Cut SQLite evidence to session freshness.",
    inputSchema: { sessionId: z.string().min(1), sourcePath: z.string().min(1) },
  }, async ({ sessionId, sourcePath }) => sessionResult(async () => {
    if (!options.sqliteObservationProvider) {
      throw new Error("FINAL_CUT_SQLITE_INSPECTION_UNAVAILABLE: no read-only observation provider is configured");
    }
    return requireSessions().observe(sessionId, sourcePath, options.sqliteObservationProvider);
  }));

  const sessionMaterializationTargetSchema = z.object({
    provider: z.literal("final-cut"),
    libraryUid: z.string().min(1),
    eventUid: z.string().min(1),
    projectUid: z.string().min(1),
    sequenceUid: z.string().min(1),
    eventName: z.string().min(1).optional(),
    materialization: z.literal("versioned").optional(),
  }).strict();

  registerValidatedTool(server, "session.materialize.preview", {
    description: "Preview deterministic versioned FCPXML materialization without staging or publishing it.",
    inputSchema: { sessionId: z.string().min(1), target: sessionMaterializationTargetSchema },
  }, async ({ sessionId, target }) => sessionResult(async () => requireMaterializations().preview(sessionId, target)));

  registerValidatedTool(server, "session.materialize.execute", {
    description: "Confirm, stage, checkpoint, and request publication of a versioned FCPXML project.",
    inputSchema: { sessionId: z.string().min(1), target: sessionMaterializationTargetSchema, confirm: z.boolean() },
  }, async ({ sessionId, target, confirm }) => sessionResult(async () => {
    if (options.sessionMaterializationPublisher) await options.canonicalRecovery?.assertClear();
    return requireMaterializations().execute(sessionId, target, confirm);
  }));

  registerValidatedTool(server, "session.materialize.status", {
    description: "Inspect a persisted materialization job after completion, blockage, or server restart.",
    inputSchema: { jobId: z.string().min(1) },
  }, async ({ jobId }) => sessionResult(async () => requireMaterializations().status(jobId)));

  registerValidatedTool(server, "session.materialize.retry", {
    description: "Resume a retryable persisted materialization job with its verified immutable artifact.",
    inputSchema: { jobId: z.string().min(1) },
  }, async ({ jobId }) => sessionResult(async () => {
    if (options.sessionMaterializationPublisher) await options.canonicalRecovery?.assertClear();
    return requireMaterializations().retry(jobId);
  }));

  registerValidatedTool(server, "session.materialize.resync", {
    description: "Read the completed versioned handoff target and create a fresh editing-session baseline for continuation.",
    inputSchema: { jobId: z.string().min(1), sessionId: z.string().min(1) },
  }, async ({ jobId, sessionId }) => sessionResult(async () => requireMaterializations().resync(jobId, sessionId)));

  const headlessRenderParametersSchema = z.object({
    outputPath: z.string().min(1),
    format: z.enum(["mp4", "mov"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frameRate: rationalTimeSchema.describe("Output frames per second, e.g. value 30 and timescale 1 as strings. Do not pass the frame duration."),
    overwrite: z.boolean().optional(),
  }).strict();
  const headlessFcpxmlTargetSchema = z.object({
    provider: z.literal("final-cut"),
    libraryUid: z.string().min(1),
    eventUid: z.string().min(1),
    projectUid: z.string().min(1),
    sequenceUid: z.string().min(1),
    eventName: z.string().min(1).optional(),
    materialization: z.enum(["versioned", "reuse-existing"]).optional(),
  }).strict();
  const workflowInput = z.object({
    projectId: z.string().min(1).optional(),
    sequenceId: z.string().min(1).optional(),
    expectedRevision: revisionValueSchema.optional(),
    query: z.string().optional(),
    render: headlessRenderParametersSchema.optional(),
    fcpxml: z.object({ outputPath: z.string().min(1), target: headlessFcpxmlTargetSchema }).strict().optional(),
    artifactPath: z.string().min(1).optional(),
    jobId: z.string().trim().min(1).optional(),
  }).strict();
  const freshProjectInput = {
    resume: resumeSchema.optional(),
    workflow: workflowInput.optional().describe("Request advisory workflowCapabilities. Pass {} for discovery or supply project, revision, render, FCPXML, and passive job inputs. Never grants approval."),
    operation: z.literal("createFreshProject").optional().describe("Check fresh project delivery before preparing an artifact."),
    targetLibraryPath: z.string().optional().describe("New absolute .fcpbundle destination for createFreshProject. Omit for unknown eligibility."),
  };
  async function inspectRequest(input: { confirmLaunch?: true; resume?: z.infer<typeof resumeSchema>; verifyCurrentTarget?: boolean; operation?: string; targetLibraryPath?: string; publishJobId?: string; workflow?: z.infer<typeof workflowInput> }, connection: boolean) {
    if (input.confirmLaunch && (!connection || !input.operation || input.resume || input.workflow || !input.targetLibraryPath)) {
      throw new Error("Launch approval requires createFreshProject and a fresh destination alone");
    }
    const fresh = input.workflow !== undefined || input.operation !== undefined || input.targetLibraryPath !== undefined;
    if (fresh && input.publishJobId) throw new Error("Choose fresh project readiness or publishJobId verification separately");
    if (input.resume) {
      if (fresh || input.publishJobId || input.verifyCurrentTarget) throw new Error("Choose resume alone");
      const result = await inspectResume(options, input.resume);
      return connection ? { state: "unavailable" as const, nativeHandoffReadiness: result } : result;
    }
    if (input.verifyCurrentTarget && !input.publishJobId) throw new Error("Current target verification requires publishJobId");
    const reference = input.publishJobId ?? input.workflow?.jobId;
    const saved = reference && (input.publishJobId || options.inspectPublishRecord || !options.canonicalRecovery)
      ? await inspectRecord(options, reference) : undefined;
    const retained = await recoveryBlocked(options);
    if (input.workflow?.jobId) {
      // An injected publisher without a durable reader can only report cached status during recovery.
      let known = !!saved;
      if (!options.inspectPublishRecord && options.canonicalRecovery) {
        try { known = options.projectPublisher?.getPublishJob(input.workflow.jobId).jobId === input.workflow.jobId; }
        catch { known = false; }
      }
      const result = { ...inspectionOnly(input.workflow.jobId),
        workflowCapabilities: passiveWorkflow(options, retained, known, await localCapabilities(runtime, options.headlessProjects, input.workflow)) };
      return connection ? { state: "unavailable" as const, nativeHandoffReadiness: result } : result;
    }
    if (input.publishJobId && !retained) {
      if (input.verifyCurrentTarget && isVerifiedPublishJob(saved, input.publishJobId) && saved.createdTarget
        && saved.result?.createdTarget && nativeTargetIdentityMatches(saved.createdTarget, saved.result.createdTarget)) {
        return inspectNativeHandoffReadiness(runtime, options, saved);
      }
      const blocked = inspectionOnly(input.publishJobId);
      return {
        ...blocked,
        ...(saved ? { publish: { jobId: saved.jobId, state: saved.state } } : {}),
        reasons: [{ code: saved ? "FINAL_CUT_PUBLISH_TARGET_UNVERIFIED" : "FINAL_CUT_PUBLISH_JOB_UNAVAILABLE",
          message: blocked.reasons[0]!.message }],
      };
    }
    if (!fresh && !retained) return connection
      ? effectiveConnectionStatus(runtime, options)
      : inspectNativeHandoffReadiness(runtime, options);

    // Never call ensureConnected, inspect the bridge or rebind a job while recovery is pending.
    const canInspect = !reference && !retained && options.canonicalRecovery && options.processMode === "headed";
    const { consoleState, host, launch, retained: newlyRetained } = canInspect
      ? await inspectHandoffHost(options, input.confirmLaunch, input.targetLibraryPath) : {};
    const session = consoleState === "unlocked" && (!host || host === "running")
      ? await inspectMcpEditor(runtime, { ...options, requireBuildAlignment: false }).catch(() => undefined)
      : undefined;
    // Composite sessions can still expose filesystem assets with the live bridge offline.
    const inspected = host === "running" && !session?.capabilities.editor.liveStateRead ? undefined : session;
    const alignment = inspected?.preflight.buildAlignment
      ?? assessBuildAlignment(options.buildFingerprint ?? FRAMEKIT_BUILD_FINGERPRINT, undefined, options.validationCommit);
    const readiness = fresh
      ? await freshProjectReadiness(options, retained || !!newlyRetained, alignment, input.targetLibraryPath, consoleState,
        inspected?.capabilities.families.native, await localCapabilities(runtime, options.headlessProjects, input.workflow), host, !!inspected, launch)
      : await createNativeHandoffReadiness(options.projectPublisher, alignment, input.publishJobId, retained);
    if (!connection) return readiness;
    return {
      state: inspected ? "ready" : "unavailable",
      nativeHandoffReadiness: readiness,
      ...(inspected ? {
        identity: inspected.identity,
        capabilities: inspected.capabilities,
        preflight: { ...inspected.preflight, nativeHandoffReadiness: readiness },
      } : {}),
    };
  }
  async function readinessResponse(input: Parameters<typeof inspectRequest>[0], connection: boolean) {
    const result = await inspectRequest(input, connection);
    const readiness = "nativeHandoffReadiness" in result ? result.nativeHandoffReadiness : result;
    return withDelivery(jsonResult(result), readiness && "deliveryGuidance" in readiness
      ? readiness.deliveryGuidance : undefined);
  }
  const resolveDelivery = deliveryResolver(options);
  registerValidatedTool(server, "connection.delivery", {
    description: "Inspect delivery with {} before connecting. Offer automatic Final Cut opening and verification, local MP4 with FCPXML, or MP4 alone when asked to choose. Change or reset the preference only on request. Never launches, imports, grants approval or changes focus.",
    inputSchema: deliveryInput,
  }, async input => jsonResult(await resolveDelivery(input)));

  registerValidatedTool(server, "connection.status", {
    description: "Use runtimeOnly:true alone for server build, renderer, signal analysis, image sharing and semantic providers without connecting. Configured services may fail on individual media. For local MP4 and optional FCPXML pass workflow:{}. For Final Cut check operation=createFreshProject and targetLibraryPath before separate approval. Pass resume alone for saved jobs.",
    modeKeys: ["runtimeOnly", "resume"],
    inputSchema: z.union([
      z.strictObject({ runtimeOnly: z.literal(true) }),
      z.strictObject(freshProjectInput).omit({ resume: true }).extend({
        confirmLaunch: z.literal(true).optional().describe("Only after explicit approval to open stopped Final Cut Pro. Pass createFreshProject and targetLibraryPath alone with this flag. Never authorizes import."),
      }),
      z.strictObject({ resume: resumeSchema }),
    ]).meta({ examples: [{ runtimeOnly: true }, { workflow: {} },
      { operation: "createFreshProject", targetLibraryPath: "/output/Edit.fcpbundle" }] }),
  }, async input => "runtimeOnly" in input ? jsonResult({
    server: { version: FRAMEKIT_VERSION, commit: FRAMEKIT_PACKAGE_COMMIT ?? FRAMEKIT_BUILD_FINGERPRINT.commit },
    pluginVersion: "unknown",
    renderer: options.runtimeInfo?.renderer ?? { id: "unknown", version: "unknown" },
    signalAnalysis: options.runtimeInfo?.localSampling ?? "unknown",
    imageRetrieval: frames ? options.runtimeInfo?.localSampling ?? "unknown" : "unavailable",
    imageSharing: options.frameReview?.sharing ?? "unavailable",
    providers: options.runtimeInfo?.providers ?? "unknown",
  }) : readinessResponse(input, true));

  registerValidatedTool(server, "editor.native.handoff.readiness", {
    description: "Check createFreshProject for ready, blocked or unknown prerequisites and a next action. Omit inputs for provider readiness or pass resume for passive history. Only verifyCurrentTarget with publishJobId requests live revalidation. Does not launch, activate, import or mutate Final Cut.",
    inputSchema: z.object({ ...freshProjectInput, verifyCurrentTarget: z.literal(true).optional(), publishJobId: z.string().trim().min(1).optional() }).strict(),
  }, async input => readinessResponse(input, false));

  registerValidatedTool(server, "editor.native.recovery.evidence.inspect", {
    description: "Read point-in-time native reservation and sender evidence without changing state or proving receiver quiescence. Recovery eligibility is unavailable.",
    inputSchema: {},
  }, async () => sessionResult(async () => {
    if (!options.canonicalRecovery?.inspectNativeRecoveryEvidence) throw new Error("CAPABILITY_UNAVAILABLE: native recovery evidence inspection is not configured");
    return options.canonicalRecovery.inspectNativeRecoveryEvidence();
  }));

  registerValidatedTool(server, "editor.native.recovery.inspect", {
    description: "Inspect recovery checkpoint evidence in the configured state directory without contacting Final Cut or clearing the checkpoint.",
    inputSchema: {},
  }, async () => sessionResult(async () => {
    if (!options.canonicalRecovery) throw new Error("CAPABILITY_UNAVAILABLE: canonical recovery checkpoint inspection is not configured");
    let evidence: Awaited<ReturnType<FileCanonicalRecoveryGuard["inspectVersioned"]>>;
    try {
      evidence = await options.canonicalRecovery.inspectVersioned();
    } catch (error) {
      const nativeReservation = await options.canonicalRecovery.inspectNativeReservation();
      if (!nativeReservation) throw error;
      return { status: "recovery-required", scope: "configured-state-directory", nativeReservation };
    }
    return evidence
      ? { status: "recovery-required", scope: "configured-state-directory", ...evidence }
      : { status: "clear", scope: "configured-state-directory" };
  }));

  registerValidatedTool(server, "editor.native.recovery.preview", {
    description: "Compare a separately authorized headed canonical read with one target-bound checkpoint. Confirmation alone does not establish authorization. Never clears the checkpoint or proves native operation quiescence.",
    inputSchema: {
      confirmHeadedRead: z.boolean().optional(),
      expectedTarget: contextTargetSchema.optional(),
      expectedCheckpointId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    },
  }, async ({ confirmHeadedRead, expectedTarget, expectedCheckpointId }) => {
    const operation = "editor.native.recovery.preview";
    if (!confirmHeadedRead || !expectedTarget || !expectedCheckpointId) {
      return mcpReadErrorResult("HEADED_READ_CONFIRMATION_REQUIRED", "recovery preview requires confirmation, target IDs, and the inspected checkpoint ID", operation);
    }
    if (!options.canonicalRecovery) return mcpReadErrorResult("CAPABILITY_UNAVAILABLE", "canonical recovery checkpoint inspection is not configured", operation);
    let evidence: Awaited<ReturnType<FileCanonicalRecoveryGuard["inspectVersioned"]>>;
    try {
      evidence = await options.canonicalRecovery.inspectVersioned();
    } catch (error) {
      return mcpReadErrorResult("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED", error instanceof Error ? error.message : String(error), operation);
    }
    if (!evidence || evidence.checkpointId !== expectedCheckpointId) return mcpReadErrorResult("CHECKPOINT_MISMATCH", "recovery checkpoint is missing or changed", operation);
    if (evidence.checkpoint.projectId !== expectedTarget.projectId || evidence.checkpoint.sequenceId !== expectedTarget.sequenceId) {
      return mcpReadErrorResult("TARGET_MISMATCH", "requested target differs from the checkpoint", operation);
    }
    const passive = await inspectMcpEditor(runtime, options);
    if (passive.identity.backend !== "final-cut-native-canonical") {
      return mcpReadErrorResult("CAPABILITY_UNAVAILABLE", "recovery preview requires the canonical native provider", operation);
    }
    try {
      return await inspectCanonicalReadForMcp(runtime, options, operation, true, expectedTarget, async () => {
        const beforeLive = await runtime.inspectLiveEditor();
        if (!liveTargetMatches(beforeLive, expectedTarget) || !beforeLive.revision?.id || !Number.isSafeInteger(beforeLive.revision.sequence)) {
          throw new Error("STALE_CONTEXT: live target or revision is unavailable before recovery read");
        }
        const snapshot = await runtime.inspectProject();
        const afterLive = await runtime.inspectLiveEditor();
        if (!liveTargetMatches(afterLive, expectedTarget) || afterLive.revision?.id !== beforeLive.revision.id
          || afterLive.revision?.sequence !== beforeLive.revision.sequence) {
          throw new Error("STALE_CONTEXT: live target or revision changed during recovery read");
        }
        if (snapshot.projectId !== expectedTarget.projectId || snapshot.timeline.id !== expectedTarget.sequenceId) {
          throw new Error("TARGET_MISMATCH: canonical snapshot differs from the checkpoint target");
        }
        const after = await options.canonicalRecovery!.inspectVersioned();
        if (!after || after.checkpointId !== expectedCheckpointId) throw new Error("CHECKPOINT_MISMATCH: checkpoint changed during canonical read");
        const observedDigest = canonicalSnapshotDigest(snapshot);
        const comparison = evidence!.checkpoint.expectedRestoreDigest === observedDigest
          ? "matches-expected-restoration"
          : evidence!.checkpoint.beforeDigest === observedDigest ? "matches-before" : "different";
        return { checkpointId: expectedCheckpointId, target: expectedTarget, observedRevision: snapshot.revision, observedLiveRevision: afterLive.revision, observedDigest, comparison, pointInTime: true, quiescence: "unproven", checkpointCleared: false };
      }, (result) => result.target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("STALE_CONTEXT:")) return mcpReadErrorResult("STALE_CONTEXT", message, operation);
      if (message.startsWith("TARGET_MISMATCH:")) return mcpReadErrorResult("TARGET_MISMATCH", message, operation);
      if (message.startsWith("CHECKPOINT_MISMATCH:")) return mcpReadErrorResult("CHECKPOINT_MISMATCH", message, operation);
      if (message.startsWith("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED:")) return mcpReadErrorResult("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED", message, operation);
      throw error;
    }
  });

  registerSkillTools(server, runtime);

  registerValidatedTool(server, "project.inspect", {
    description: "Read a bound session baseline or perform an explicit canonical project resync before editing.route selects a capability-checked path.",
    inputSchema: timelineReadbackSchema,
  }, async ({ sessionId, requestedCanonical, finalVerification, confirmHeadedRead, expectedTarget }) => {
    if (sessionId) {
      const { stored, decision } = await prepareSessionReadback(sessionId, requestedCanonical, finalVerification);
      if (decision.route === "session" || decision.route === "fast-observation") {
        return jsonResult({
          sessionId,
          readback: decision,
          session: stored.document,
          snapshot: stored.document.base,
        });
      }
      return inspectCanonicalReadForMcp(runtime, options, "project.inspect", confirmHeadedRead, expectedTarget,
        async () => ({ sessionId, readback: decision, ...await canonicalResyncSession(sessionId, stored.document.provider?.id) }),
        (result) => ({ projectId: result.snapshot.projectId, sequenceId: result.snapshot.timeline.id }));
    }
    return inspectCanonicalReadForMcp(runtime, options, "project.inspect", confirmHeadedRead, expectedTarget,
      () => runtime.inspectProject(), (result) => ({ projectId: result.projectId, sequenceId: result.timeline.id }));
  });

  registerValidatedTool(server, "artifact.inspect", {
    description: "Identify the managed FCPXML artifact used by the background artifact.edit and artifact.publish workflows.",
    inputSchema: {},
  }, async () => jsonResult(await runtime.inspectArtifact()));

  registerValidatedTool(server, "project.list", {
    description: "List projects and their stable Final Cut sequence identities, including the active target.",
    inputSchema: {},
  }, async () => {
    try {
      return jsonResult(await runtime.listProjects());
    } catch (error) {
      const inspectionError = serializeFinalCutLibraryInspectionError(error);
      if (inspectionError) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify(inspectionError) }],
        };
      }
      return capabilityUnavailableErrorResult(error);
    }
  });

  registerValidatedTool(server, "project.select", {
    description: "Select one project and, when it has multiple sequences, one explicit sequence; ambiguous targets fail closed.",
    inputSchema: {
      projectId: z.string().min(1),
      sequenceId: z.string().min(1).optional(),
    },
  }, async ({ projectId, sequenceId }) => {
    try {
      return jsonResult(await runtime.selectProject({ projectId, sequenceId }));
    } catch (error) {
      return capabilityUnavailableErrorResult(error);
    }
  });

  registerValidatedTool(server, "headless.project.create", {
    description: "Create and persist a new headless project from Timeline IR. For an existing project use headless.project.open. Register local sources with headless.media.register.",
    inputSchema: { timeline: headlessTimelineInputSchema },
  }, async ({ timeline }) => sessionResult(async () => requireHeadlessProjects().create(timeline as TimelineIr)));

  registerValidatedTool(server, "headless.project.list", {
    description: "List persisted Framekit-owned projects and their stable canonical revisions.",
    inputSchema: {},
  }, async () => sessionResult(() => requireHeadlessProjects().list()));

  registerValidatedTool(server, "headless.project.open", {
    description: "Open a persisted Framekit-owned project and fail closed if registered media changed or is missing.",
    inputSchema: { projectId: z.string().min(1) },
  }, async ({ projectId }) => sessionResult(() => requireHeadlessProjects().open(projectId)));

  registerValidatedTool(server, "headless.project.inspect", {
    description: "Inspect the current persisted Framekit Timeline IR, exact revision and optional timeline.project.brandKit. Use approved-preview with set-brand-kit to review project defaults.",
    inputSchema: { projectId: z.string().min(1) },
  }, async ({ projectId }) => sessionResult(() => requireHeadlessProjects().inspect(projectId)));

  const memory = () => {
    if (!options.editorialMemory) throw new Error("MEMORY_UNAVAILABLE: project memory is not configured");
    return options.editorialMemory;
  };
  const treatmentId = z.string().trim().min(1).max(200);
  const scope = { ...briefTargetSchema, treatmentId };
  const expectedDigest = z.string().regex(/^[a-f0-9]{64}$/).describe("Copy digest from the latest memory inspection or plan.");
  const details = {
    author: z.string().trim().min(1).max(200), rationale: z.string().trim().min(1).max(2000),
    references: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
  };
  const decision = z.discriminatedUnion("kind", [
    z.object({ ...details, kind: z.literal("direction"), value: timelineIrTextSchema, origin: z.literal("explicit") }).strict(),
    z.object({ ...details, kind: z.literal("preference"), key: timelineIrTextSchema, value: timelineIrTextSchema,
      origin: z.enum(["explicit", "inferred"]) }).strict(),
    z.object({ ...details, kind: z.literal("shot"), occurrenceId: timelineIrTextSchema, value: z.enum(["select","reject"]),
      evidenceId: z.string().regex(/^[a-f0-9]{64}$/), origin: z.literal("explicit") }).strict(),
  ]);
  registerValidatedTool(server, "headless.memory.inspect", {
    description: "Inspect local decision history and the selected treatment without running analysis. Omit treatmentId to recover all treatments in this project. History includes superseded and stale records.",
    inputSchema: { ...briefTargetSchema, treatmentId: treatmentId.optional() },
  }, async input => sessionResult(() => memory().inspect(input)));

  registerValidatedTool(server, "headless.memory.record", {
    description: "Record a treatment direction, preference or occurrence choice with rationale. Correct a decision using supersedes. Copy the occurrence and evidenceId from headless.memory.plan. No edit is authorized.",
    inputSchema: { ...scope, decision, expectedDigest, supersedes: z.string().uuid().optional() },
  }, async input => sessionResult(() => memory().record(input)));

  registerValidatedTool(server, "headless.memory.forget", {
    description: "Erase an active decision and its superseded predecessors in one treatment. Preserves the project timeline, approved edits and source analysis.",
    inputSchema: { ...scope, expectedDigest, decisionId: z.string().uuid() },
  }, async input => sessionResult(() => memory().forget(input)));

  registerValidatedTool(server, "headless.memory.plan", {
    description: "Build an advisory shortlist of placed shots for one treatment. Reuse verified project evidence or run the configured visual analyzer. Review conflicts and invalidations. Requires separate edit preview and approval.",
    inputSchema: scope,
  }, async input => sessionResult(() => memory().plan(input)));

  const sceneQuery = z.object({
    role: z.string().min(1).optional(), occurrenceId: z.string().min(1).optional(),
    at: rationalTimeSchema.optional().describe("Exact timeline time, inclusive start and exclusive end."),
  }).strict();
  const sceneTarget = { ...briefTargetSchema, query: sceneQuery };
  const inspectScenes = async ({ projectId, sequenceId, expectedRevision }: { projectId: string; sequenceId: string; expectedRevision: ContextRevision }) => {
    const project = await requireHeadlessProjects().open(projectId);
    if (project.timeline.sequence.id !== sequenceId || !isDeepStrictEqual(project.timeline.revision, expectedRevision)) {
      throw new Error("SCENE_STALE: inspect the current project and sequence before resolving scenes");
    }
    return project;
  };

  registerValidatedTool(server, "headless.scene.query", {
    description: "Read narrative annotations for an exact revision. Intersect role, occurrenceId and timeline time. Review all matches, conflicts and stale evidence before choosing one occurrence.",
    inputSchema: sceneTarget,
  }, async input => sessionResult(async () => resolveScenes(await inspectScenes(input), input.query)));

  registerValidatedTool(server, "headless.scene.preview", {
    description: "Preview extending one evidence-backed occurrence in place. Clarify ambiguous results first. Review the exact change and obtain approval before headless.edit.approved-execute.",
    inputSchema: { ...sceneTarget, extendBy: rationalTimeSchema.describe("Positive additional source duration in seconds.") },
  }, async input => sessionResult(async () => {
    const project = await inspectScenes(input);
    const { selection, operation } = planSceneExtension(project, input.query, input.extendBy);
    if (!operation) return selection;
    const preview = await requireHeadlessProjects().previewApprovedEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.expectedRevision, operations: [operation],
    }, input.sequenceId);
    if (!isDeepStrictEqual(preview.before, project)) throw new Error("SCENE_STALE: project changed during preview");
    return { selection, ...preview };
  }));

  registerValidatedTool(server, "headless.brief.create", {
    description: "Create a reviewable creative-brief draft for an exact headless project revision. This does not edit the timeline.",
    inputSchema: { ...briefTargetSchema, brief: creativeBriefSchema },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().create(input)));

  registerValidatedTool(server, "headless.brief.inspect", {
    description: "Inspect the current brief, pending review items and registered source coverage for an exact headless project revision.",
    inputSchema: briefTargetSchema,
  }, async (input) => sessionResult(() => requireHeadlessBriefs().inspect(input)));

  registerValidatedTool(server, "headless.brief.plan-scenes", {
    description: "Propose ordered scene budgets on the project frame grid using the current brief digest. Inspect draft constraints and missing evidence before acceptance. No timeline placement or edit approval.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1) },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().planScenes(input)));

  registerValidatedTool(server, "headless.brief.compare-treatments", {
    description: "Compare calm and social edit plans on an empty timeline using an accepted brief and an authorized local reference. Analyze timing and framing only. Review the chosen edit through headless.edit-json.preview before explicit approval.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1),
      reference: z.object({ path: z.string().startsWith("/"), sha256: z.string().regex(/^[a-f0-9]{64}$/),
        authorized: z.literal(true).describe("Confirm permission to analyze this local reference.") }).strict() },
  }, async (input, extra) => sessionResult(() => compareReferenceTreatments(requireHeadlessBriefs(),
    requireHeadlessProjects(), options.analyzeReferenceStyle, input, extra.mcpReq.signal)));

  const narrationRange = { startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive() };
  registerValidatedTool(server, "headless.brief.preview-b-roll", {
    description: "Preview silent B-roll over annotated primary dialogue. Supply half-open sequence frames and exact scene event requirements. Include all protected face or text intervals. Inspect gaps and review placements in motion. No edit or approval token.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1),
      narration: z.array(z.object({ ...narrationRange, occurrenceId: timelineIrTextSchema,
        text: timelineIrTextSchema, requirement: timelineIrTextSchema }).strict()).min(1).max(32),
      protectedIntervals: z.array(z.object({ ...narrationRange, reason: timelineIrTextSchema }).strict()).max(256) },
  }, async input => sessionResult(async () => {
    const projects = requireHeadlessProjects();
    const briefs = requireHeadlessBriefs();
    const plan = await briefs.planScenes(input);
    const project = await projects.inspect(input.projectId);
    const scenes = resolveScenes(project, {});
    if (scenes.stale.some(item => item.binding.protected)) throw new Error("SCENE_STALE: review protected scenes");
    const result = planNarrationOverlays(project.timeline, plan, input.narration, input.protectedIntervals,
      scenes.matches.filter(scene => scene.protected).map(({ sceneId, start, end }) => ({ sceneId, start, end })));
    const preview = result.operations.length ? await projects.previewEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.expectedRevision, operations: result.operations,
    }, input.sequenceId) : undefined;
    if ((preview && !isDeepStrictEqual(preview.before, project)) || !isDeepStrictEqual(plan, await briefs.planScenes(input))) {
      throw new Error("STALE_CONTEXT: refresh the brief and project");
    }
    return { schemaVersion: 1, binding: plan.binding, planStatus: plan.status, frameDuration: plan.frameDuration,
      ...result, warnings: preview?.warnings ?? [], reviewRequired: true,
      notice: "Annotations supply action meaning. Check the source and gaps, then review operations with headless.edit.approved-preview before explicit approval." };
  }));

  registerValidatedTool(server, "headless.brief.storyboard", {
    description: "Review actual candidate stills from the current scene plan and identify missing or uncertain shots. Use nextOffset as offset. Images stay under visual-reviews unless agent sharing is enabled. No edit approval.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1),
      offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(8).optional() },
  }, async (input, extra) => {
    try {
      return await reviewStoryboard(requireHeadlessBriefs(), requireHeadlessProjects(), options.frameReview, input, extra.mcpReq.signal);
    } catch (error) {
      extra.mcpReq.signal.throwIfAborted();
      return sessionResult(async () => { throw error; });
    }
  });

  registerValidatedTool(server, "headless.brief.inspect-timeline-coverage", {
    description: "Inspect exact source-range placement in the accepted headless timeline. This does not verify rendered output, content meaning, visibility, audibility, or native edits.",
    inputSchema: briefTargetSchema,
  }, async (input) => sessionResult(() => requireHeadlessBriefs().inspectTimelineCoverage(input)));

  registerValidatedTool(server, "headless.brief.inspect-render", {
    description: "Compare a reverified headless artifact's duration and aspect ratio with an accepted brief at the same revision. This does not authenticate the edit chain or establish complete brief or native acceptance.",
    inputSchema: { ...briefTargetSchema, renderId: z.string().min(1) },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().inspectRender(input)));

  registerValidatedTool(server, "headless.brief.preview-render-correction", {
    description: "Propose review-only dimensions for an aspect-ratio mismatch on a reverified render. This may stretch footage and does not authorize a render or edit.",
    inputSchema: { ...briefTargetSchema, renderId: z.string().min(1) },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().previewRenderCorrection(input)));

  registerValidatedTool(server, "headless.evidence.begin", {
    description: "Start a same-process headless evidence segment from a caller-confirmed, accepted brief and exact project revision. This does not authorize any edit.",
    inputSchema: { ...briefTargetSchema, confirmed: z.literal(true) },
  }, async ({ confirmed, ...target }) => sessionResult(async () => {
    const current = await requireHeadlessBriefs().inspectTimelineCoverage(target);
    return { sessionId: sessionEvidence.begin(current.binding, confirmed), binding: current.binding,
      notice: "Headless same-process tracking only; this does not authenticate a human or authorize an edit." };
  }));

  registerValidatedTool(server, "headless.evidence.inspect", {
    description: "Inspect a same-process chain of caller-approved headless edits and a captured, reverified render. This is not native acceptance or complete brief conformance.",
    inputSchema: { ...briefTargetSchema, sessionId: z.string().min(1), renderId: z.string().min(1) },
  }, async ({ sessionId, renderId, ...target }) => sessionResult(async () => {
    const inspection = await requireHeadlessBriefs().inspectRender({ ...target, renderId });
    if (inspection.status === "unavailable" || !inspection.binding) return { status: "unavailable", notice: "Current brief or artifact evidence is unavailable." };
    const render = await requireHeadlessProjects().inspectRender(renderId);
    const { artifactDigest, ...binding } = inspection.binding;
    const tracked = sessionEvidence.inspect(sessionId, binding, render);
    if (tracked.status !== "observed") return tracked;
    const current = await requireHeadlessBriefs().inspectTimelineCoverage(target);
    if (!isDeepStrictEqual(current.binding, binding)) return { status: "unavailable", notice: "Project or brief changed during evidence inspection." };
    return { ...tracked, artifactDigest, briefChecks: inspection.checks, ...(inspection.timelineCoverage ? { timelineCoverage: inspection.timelineCoverage } : {}),
      ...(inspection.timelineMusic ? { timelineMusic: inspection.timelineMusic } : {}),
      nativeAcceptance: "unavailable", conformance: inspection.status };
  }));

  registerValidatedTool(server, "headless.brief.revise", {
    description: "Revise a brief from its reviewed digest; this invalidates its previous acceptance and does not edit the timeline.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1), brief: creativeBriefSchema },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().revise(input)));

  registerValidatedTool(server, "headless.brief.accept", {
    description: "Record explicit user acceptance of the exact reviewed brief and source coverage. Only call after the user confirms; this does not authorize an editor operation.",
    inputSchema: { ...briefTargetSchema, expectedDigest: z.string().min(1), confirmed: z.boolean() },
  }, async (input) => sessionResult(() => requireHeadlessBriefs().accept(input)));

  registerValidatedTool(server, "headless.media.register", {
    description: "Register a local file in an existing headless project. This writes a revision with digest and ffprobe metadata. Use the returned media ID for analysis or preview insert-occurrence for placement.",
    inputSchema: {
      projectId: z.string().min(1),
      sourcePath: z.string().min(1).describe("Local media file accessible to the server."),
      expectedRevision: revisionValueSchema.optional().describe("Copy the current revision from headless.project.inspect with its id, sequence and timestamp unchanged. Refresh after every write."),
    },
  }, async ({ projectId, sourcePath, expectedRevision }) => sessionResult(() => requireHeadlessProjects().registerMedia(projectId, sourcePath, expectedRevision)));

  registerValidatedTool(server, "headless.media.search", {
    description: "Search one Framekit-owned project's registered media by ID, name, or source path without contacting Final Cut.",
    inputSchema: { projectId: z.string().min(1), query: z.string() },
  }, async ({ projectId, query }) => sessionResult(() => requireHeadlessProjects().searchMedia(projectId, query)));

  const externalEditSchema = z.object({
    schemaVersion: z.literal(1),
    clips: z.array(z.object({
      id: z.string().min(1), mediaId: z.string().min(1),
      sourceStartTime: rationalTimeSchema, durationTime: rationalTimeSchema,
      nativeAudioRole: z.string().regex(/^dialogue(?:\.[^.]+)?$/).refine((role) => !/[\t\r\n]/.test(role)).optional(),
    }).strict()).min(1),
    title: z.object({
      id: z.string().min(1), text: z.string().min(1),
      startTime: rationalTimeSchema, durationTime: rationalTimeSchema,
    }).strict().optional(),
    music: z.object({
      id: z.string().min(1), mediaId: z.string().min(1), sourceStartTime: rationalTimeSchema,
      startTime: rationalTimeSchema, durationTime: rationalTimeSchema, gainDb: z.number().finite(),
    }).strict().optional(),
  }).strict();
  registerValidatedTool(server, "headless.edit-json.preview", {
    description: "Preview a versioned external edit against a Framekit project without mutation.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), expectedRevision: revisionValueSchema, edit: externalEditSchema },
  }, async ({ projectId, sequenceId, expectedRevision, edit }) => sessionResult(async () => {
    const service = requireHeadlessProjects();
    const project = await service.inspect(projectId);
    let operations = externalEditOperations(edit, project.timeline, expectedRevision);
    if (edit.title) {
      const unbound = await service.previewEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId);
      verifyExternalEditExportable(unbound.after.timeline);
      const font = service.selectTitleFont([edit.title.text]);
      operations = operations.map((operation) => operation.type === "add-title" ? { ...operation, title: { ...operation.title, font } } : operation);
    }
    const preview = await service.previewEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId);
    verifyExternalEditExportable(preview.after.timeline);
    return { ...preview, planDigest: externalEditPlanDigest(preview.command) };
  }));

  registerValidatedTool(server, "headless.edit-json.execute", {
    description: "Execute a versioned external edit against a Framekit project revision and record the approved transition in an active headless.evidence session.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), expectedRevision: revisionValueSchema, edit: externalEditSchema, approved: z.literal(true), planDigest: z.string().regex(/^[a-f0-9]{64}$/) },
  }, async ({ projectId, sequenceId, expectedRevision, edit, planDigest }) => sessionResult(async () => {
    const service = requireHeadlessProjects();
    const project = await service.inspect(projectId);
    let operations = externalEditOperations(edit, project.timeline, expectedRevision);
    if (edit.title) {
      const unbound = await service.previewEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId);
      if (!samePreviewBase(project.timeline, unbound.before.timeline)) {
        throw new Error("EXTERNAL_EDIT_STALE_PREVIEW: project changed during preview verification");
      }
      verifyExternalEditExportable(unbound.after.timeline);
      const font = service.selectTitleFont([edit.title.text]);
      operations = operations.map((operation) => operation.type === "add-title" ? { ...operation, title: { ...operation.title, font } } : operation);
    }
    const preview = await service.previewEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId);
    if (!samePreviewBase(project.timeline, preview.before.timeline)) {
      throw new Error("EXTERNAL_EDIT_STALE_PREVIEW: project changed during preview verification");
    }
    verifyExternalEditExportable(preview.after.timeline);
    if (externalEditPlanDigest(preview.command) !== planDigest) throw new Error("EXTERNAL_EDIT_STALE_PREVIEW: approved edit does not match preview");
    try {
      const executed = await service.executeEdit(projectId, { schemaVersion: 1, expectedRevision, operations }, sequenceId, {
        baseDigest: timelineIrDigest(preview.before.timeline),
        resultDigest: timelineIrDigest(preview.after.timeline),
      });
      await trackApprovedEdit(projectId, sequenceId, executed, "approved-edit", planDigest);
      return executed;
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError) sessionEvidence.invalidate(projectId, sequenceId);
      throw error;
    }
  }));

  registerValidatedTool(server, "headless.edit.preview", {
    description: "Inspect a headless Timeline IR edit without mutation or approval token. For approval use headless.edit.approved-preview instead.",
    inputSchema: {
      projectId: z.string().min(1),
      sequenceId: z.string().min(1),
      expectedRevision: revisionValueSchema,
      // SDK v1 negotiates read-only preview with unconstrained array items.
      // Keep its discovery shape and validate every item before the callback.
      operations: z.array(z.unknown()).pipe(headlessOperationsSchema),
    },
  }, async ({ projectId, sequenceId, expectedRevision, operations }) => sessionResult(() => requireHeadlessProjects().previewEdit(projectId, {
    schemaVersion: 1,
    expectedRevision,
    operations,
  }, sequenceId)));

  registerValidatedTool(server, "headless.feedback.preview", {
    description: "Review a correction against the current verified headless render. Bind one occurrence and a half-open sequence frame range. Keep or reject without editing, or adjust with an explicit change. Review the diff and downstream moves before headless.edit.approved-execute with fresh approval.",
    inputSchema: z.object({
      ...briefTargetSchema,
      renderId: z.string().min(1),
      artifactDigest: z.string().regex(/^[a-f0-9]{64}$/).describe("observation.fileDigest from headless.render.reverify"),
      occurrenceId: z.string().min(1), mediaId: z.string().min(1), sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
      startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(),
      decision: z.enum(["keep", "reject", "adjust"]), reason: z.string().trim().min(1).max(400),
      priorFeedbackUndoId: z.string().min(1).optional().describe("Immediate prior feedback undoId or seriesUndoId to extend a restorable series"),
      change: z.discriminatedUnion("type", [
        z.object({ type: z.literal("shorten-pause"), retainFrames: z.number().int().nonnegative() }).strict(),
        z.object({ type: z.literal("restore-onset"), frames: z.number().int().positive() }).strict(),
        z.object({ type: z.literal("keep-take"), retainedOccurrenceId: z.string().min(1) }).strict(),
        z.object({ type: z.literal("music-gain"), gainDb: z.number().finite().min(-60).max(0) }).strict(),
        z.object({ type: z.literal("caption-duration"), titleId: z.string().min(1), durationFrames: z.number().int().positive() }).strict(),
      ]).optional(),
    }).strict(),
  }, async input => sessionResult(async () => {
    const projects = requireHeadlessProjects();
    if (!projects.previewFeedback) throw new Error("HEADLESS_FEEDBACK_UNAVAILABLE: this provider cannot bind verified renders");
    return projects.previewFeedback(input);
  }));

  registerValidatedTool(server, "headless.edit.approved-preview", {
    description: "Preview Timeline IR operations against the current headless revision without changing the timeline. Review warnings and changes, then ask for explicit approval before headless.edit.approved-execute.",
    inputSchema: {
      projectId: z.string().min(1),
      sequenceId: z.string().min(1),
      expectedRevision: revisionValueSchema,
      annotations: z.array(z.object({
        sceneId: timelineIrTextSchema, occurrenceId: timelineIrTextSchema, role: timelineIrTextSchema,
        origin: z.enum(["explicit", "inferred", "unknown"]), rationale: timelineIrTextSchema,
        protected: z.boolean(), evidence: z.array(z.object({
          ref: timelineIrTextSchema, start: rationalTimeSchema, end: rationalTimeSchema,
        }).strict()).describe("Observation references and covered source intervals. Empty evidence cannot authorize a scene preview."),
      }).strict()).optional().describe("Replace all project scene annotations with operations set to []. Use [] to clear annotations. Review provenance before approval."),
      operations: headlessOperationsSchema,
    },
  }, async ({ projectId, sequenceId, expectedRevision, operations, annotations }) => sessionResult(() => requireHeadlessProjects().previewApprovedEdit(projectId, {
    schemaVersion: 1,
    expectedRevision,
    ...(annotations ? { annotations } : {}),
    operations,
  }, sequenceId)));

  registerValidatedTool(server, "headless.edit.approved-execute", {
    description: "Persist the exact headless.edit.approved-preview after explicit approval. After success call headless.project.inspect to verify the new revision and keep undoId. For decision plans use the matching decision execution tool.",
    inputSchema: z.strictObject({
      projectId: z.string().min(1),
      sequenceId: z.string().min(1),
      previewToken: z.string().min(1).describe("Single-use token from headless.edit.approved-preview in this server process. Preview again after ten minutes, restart or failure."),
      approved: z.literal(true).describe("Only after the user approves this exact preview."),
    }),
  }, async ({ projectId, sequenceId, previewToken }) => sessionResult(async () => {
    try {
      const edit = await requireHeadlessProjects().executeApprovedEdit(projectId, sequenceId, previewToken);
      await trackApprovedEdit(projectId, sequenceId, edit, "approved-edit");
      return edit;
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError) sessionEvidence.invalidate(projectId, sequenceId);
      throw error;
    }
  }));

  registerValidatedTool(server, "headless.edit.execute", {
    description: "Direct headless write that checks the revision but does not enforce approval. For reviewed edits use headless.edit.approved-preview and headless.edit.approved-execute.",
    inputSchema: {
      projectId: z.string().min(1),
      sequenceId: z.string().min(1),
      expectedRevision: revisionValueSchema,
      operations: headlessOperationsSchema,
    },
  }, async ({ projectId, sequenceId, expectedRevision, operations }) => sessionResult(() => requireHeadlessProjects().executeEdit(projectId, {
    schemaVersion: 1,
    expectedRevision,
    operations,
  }, sequenceId)));

  registerValidatedTool(server, "headless.edit.undo", {
    description: "Restore and verify the prior headless timeline using the matching undoId and current revision. This writes a revision. Arbitrary saved-revision readback is a JavaScript API outside MCP.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), undoId: z.string().min(1),
      expectedRevision: revisionValueSchema.describe('Copy the entire current revision with id, sequence and timestamp unchanged. If the client uses a named binding, keep "expectedRevision":"@expectedRevision" as one value. The client expands it before MCP validation.') },
  }, async ({ projectId, sequenceId, undoId, expectedRevision }) => sessionResult(() => requireHeadlessProjects().undoEdit(projectId, sequenceId, undoId, expectedRevision)));


  const count = z.number().int().nonnegative();
  const outcome = z.enum(analysisOutcomes);
  const roughCutExecutionPlanSchema = z.object({
    observationDiagnostics: observationDiagnosticsSchema.optional(),
    diagnostics: z.object({
      counts: z.object({ input: count, indexed: count, filtered: count, candidates: count }).strict(),
      cause: z.enum(["wrong_context", "unsupported_media", "stale_evidence", "no_query_matches", "no_ranges"]),
      missingEvidence: z.array(z.enum(["project_media", "video", "current_analysis", "matching_entries", "usable_ranges"])),
      nextAction: z.enum(["check_project", "import_video", "analyze_source", "change_query", "configure_provider",
        "repair_provider", "review_footage"]),
      requirements: z.object({
        silentVisual: z.array(z.literal(analysisRequirements.silentVisual[0])).length(1),
        transcription: z.array(z.literal(analysisRequirements.transcription[0])).length(1),
        loudness: z.array(z.literal(analysisRequirements.loudness[0])).length(1),
        noiseReduction: z.array(z.literal(analysisRequirements.noiseReduction[0])).length(1),
        semanticTags: z.array(z.literal(analysisRequirements.semanticTags[0])).length(1),
      }).strict(),
      readiness: z.object({ metadata: outcome, speech: outcome, audio: outcome, noise: outcome, visual: outcome }).strict(),
    }).strict().optional(),
    candidateDiagnostics: z.object({
      inputCount: count, indexedCount: count, filteredCount: count, candidateCount: count,
      rejected: z.object({ audioOnly: count, retrievalOnly: count, noRange: count, duplicate: count,
        noMatch: count, stale: count }).strict(),
      missingActions: z.array(z.string()),
    }).strict().optional(),
    planner: z.object({ id: z.string().min(1), version: z.number().int().nonnegative() }).strict(),
    revision: revisionValueSchema,
    query: z.record(z.string(), z.unknown()),
    shots: z.array(z.object({
      order: z.number().int().positive(),
      sourceIdentity: z.object({
        mediaId: z.string().min(1),
        source: z.string().min(1),
        sourceDigest: z.string().optional(),
        mediaKind: z.enum(["video", "audio"]).optional(),
        duration: z.number().finite().positive().optional(),
      }).strict(),
      range: z.object({
        start: z.number().finite().nonnegative(),
        end: z.number().finite().positive(),
        startTime: rationalTimeSchema.optional(),
        durationTime: rationalTimeSchema.optional(),
      }).strict(),
      confidence: z.number().finite().nonnegative(),
      matchedProperties: z.array(z.string()),
      visualEvidence: z.object({
        kind: z.enum(["scene", "subject"]), id: z.string(), label: z.string().optional(),
        confidence: z.number().min(0).max(1).nullable(),
        analyzer: evidenceProviderSchema.extend({
          samplingPolicy: z.string().min(1).optional(), schemaVersion: z.number().int().positive().optional(),
        }),
      }).strict().optional(),
      rationale: z.string().min(1),
      evidence: z.object({
        kind: z.literal("speech"),
        transcript: z.string(),
        wordCount: z.number().int().nonnegative(),
        averageWordConfidence: z.number().finite().min(0).max(1),
        vad: z.object({
          kind: z.enum(["speech", "silence", "breath", "laughter", "noise"]),
          confidence: z.number().finite().min(0).max(1).optional(),
        }).strict().optional(),
        audio: z.object({
          integratedLufs: z.number().finite().optional(),
          truePeakDb: z.number().finite().optional(),
          silenceMs: z.number().finite().nonnegative().optional(),
        }).strict().optional(),
      }).strict().optional(),
    }).strict()),
    warnings: z.array(z.string()),
  }).strict();
  registerValidatedTool(server, "headless.fcpxml.export", {
    description: "Export the inspected headless revision to a new FCPXML file for an explicit target. Check artifact.verified. This does not open Final Cut or create a native project.",
    inputSchema: z.object({ projectId: z.string().min(1), sequenceId: z.string().min(1), expectedRevision: revisionValueSchema, outputPath: z.string().min(1), target: headlessFcpxmlTargetSchema })
      .describe(boundInputs + ' Copy expectedRevision and target as whole values.'),
  }, async ({ projectId, sequenceId, expectedRevision, outputPath, target }) => sessionResult(() => requireHeadlessProjects().exportFcpxml(projectId, sequenceId, expectedRevision, outputPath, target)));
  const headlessRoughCutRequestSchema = z.object({
    projectId: z.string().min(1),
    sequenceId: z.string().min(1),
    plan: roughCutExecutionPlanSchema.describe("Copy the entire plan including diagnostics. Omit planDigest and approval from preview."),
    operations: headlessOperationsSchema.optional(),
    sourceAudioPolicy: z.literal("preserve-and-mix").optional().describe("Retain source audio and mix registered audio/music occurrences using their configured gain."),
    render: headlessRenderParametersSchema.describe("Copy outputIntent.render for replay. Use outputIntent.fcpxml for optional editable XML."),
    fcpxml: z.object({
      path: z.string().min(1),
      target: headlessFcpxmlTargetSchema,
      overwrite: z.boolean().optional(),
    }).strict().optional(),
  }).strict();

  registerValidatedTool(server, "headless.render", {
    description: "Write and verify an MP4 or MOV from a placed headless timeline. Pin the inspected revision. Only status passed indicates success. Use headless.render.reverify before reusing an artifact.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      sequenceId: z.string().min(1),
      expectedRevision: revisionValueSchema.optional(),
      parameters: headlessRenderParametersSchema,
    }).describe(boundInputs + ' When a client binds the parameters object, copy "parameters":"@parameters" unchanged. It already contains the output path and frame rate.'),
  }, async ({ projectId, sequenceId, expectedRevision, parameters }) => {
    try {
      const record = await requireHeadlessProjects().render(projectId, sequenceId, parameters, expectedRevision);
      sessionEvidence.recordRender(projectId, sequenceId, record);
      return { ...jsonResult(record), ...(record.status !== "passed" ? { isError: true } : {}) };
    } catch (error) {
      return sessionResult(async () => { throw error; });
    }
  });

  const frames = options.frameReview && options.headlessProjects ? new FrameReviews(options.headlessProjects, options.frameReview) : undefined;
  const storyboardPages = new Map<string, {
    request: HeadlessRoughCutRequest; planDigest: string; offset: number; expiresAt: number;
  }>();
  type GuidedReview = { request: HeadlessRoughCutRequest; choice?: Awaited<ReturnType<typeof resolveDelivery>> };
  const reviews = new Map<string, GuidedReview>();
  // Only completed previews belong in the executable review map.
  const pendingOutputs = new Map<string, GuidedReview>();
  registerValidatedTool(server, "headless.rough-cut.preview", {
    description: "Start with guided for a brief and authorized footage. Resolve connection.delivery before planning. Set destination to mp4, mp4-fcpxml or final-cut. Only assistance=manual requests linked files before dispatch. Review delivery.lastVerifiedStage and the exact target. Use sources={projectId,expectedRevision,queries} for indexed project footage or an array of authorized local paths. Creates a fresh local project after source selection. Supply actions in brief order for timed visual selection. Check analysis, missingActions and actionCoverage. Unverified whole clips do not establish action coverage. If next offers rough-cut.plan, replay its arguments. Otherwise use the top-level compactReview once across sources when available. Only if neither is available, use per-source compactReview requests in analysis. Review all shots, warnings, storyboard pages and outputs before approval. Choose exactly one mode. Send guided, storyboardCursor alone, reviewProposal with render or guidedPlanDigest, or projectId, sequenceId, the complete returned plan and render. Omit fcpxml for video alone. Changes require fresh preview and approval.",
    modeKeys: ["guided", "storyboardCursor", "guidedPlanDigest", "reviewProposal", "plan"],
    inputSchema: z.union([z.object({ guided: guidedSchema.describe("Use explicit actions with targetSeconds, maxShots, optionalActions and excludedLabels to select supported visual ranges. Review durationMet and omittedActions before approval.") }).strict(), headlessRoughCutRequestSchema,
      headlessRoughCutRequestSchema.pick({ render: true, fcpxml: true }).extend({ reviewProposal: z.uuid() }).strict(),
      z.object({ reviewProposal: z.uuid(), guidedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/)
        .describe("Carry the original guided outputs into a new preview for this reviewed project.") }).strict(),
      z.object({ storyboardCursor: z.uuid().describe("Resume the next 12 shots and titles using storyboard.nextCursor in this session within 15 minutes.") }).strict()]).meta({ examples: [
        { guided: { name: "Coffee", brief: "Show the pour", sources: ["/media/pour.mov"],
          videoPath: "/output/edit.mp4", xmlPath: "/output/edit.fcpxml" } },
        { reviewProposal: "00000000-0000-4000-8000-000000000001", render: { outputPath: "/output/edit.mp4",
          format: "mp4", width: 1920, height: 1080, frameRate: { value: "24", timescale: "1" } } },
      ] }),
  }, async (input, extra) => {
    try {
      const projects = requireHeadlessProjects();
      const page = "storyboardCursor" in input ? storyboardPages.get(input.storyboardCursor) : undefined;
      if ("storyboardCursor" in input && (!page || page.expiresAt <= Date.now())) {
        throw new Error("HEADLESS_STORYBOARD_EXPIRED: preview the plan again in this session");
      }
      const proposal = "reviewProposal" in input ? frames?.proposal(input.reviewProposal) : undefined;
      if ("reviewProposal" in input && !proposal) throw new Error("VISUAL_UNAVAILABLE: review frames first");
      const original = "guidedPlanDigest" in input
        ? reviews.get(input.guidedPlanDigest) ?? pendingOutputs.get(input.guidedPlanDigest) : undefined;
      if ("guidedPlanDigest" in input && (!original?.choice || original.request.projectId !== proposal?.projectId
        || original.request.sequenceId !== proposal.sequenceId || !isDeepStrictEqual(original.request.plan.revision, proposal.plan.revision))) {
        throw new Error("GUIDED_REVIEW_UNAVAILABLE: review the same project and revision before carrying outputs forward");
      }
      const selected = "guided" in input ? await selectDelivery(input.guided, resolveDelivery) : undefined;
      if (selected?.pause) return jsonResult(selected.pause);
      let preflight;
      if (selected?.intent.mode === "automatic") {
        if (selected.choice.resolved) {
          const readiness = await inspectRequest({ operation: "createFreshProject",
            targetLibraryPath: selected.intent.targetLibraryPath }, false);
          if ("workflowCapabilities" in readiness) {
            preflight = readiness.workflowCapabilities;
            const gate = preflight.operations.import;
            selected.choice = { ...selected.choice, resolved: gate.status === "ready", readiness: gate.status,
              reason: gate.reason, nextAction: gate.nextAction };
          }
        } else {
          // A stopped or incompatible editor must not bootstrap a live readiness probe.
          const { reason, readiness, nextAction } = selected.choice;
          preflight = { advisory: true, operations: { ...await localCapabilities(runtime, projects),
            import: step(readiness, reason, nextAction) } };
        }
      }
      const prepared = selected
        ? await prepareGuidedCut(selected.input, projects, runtime, extra.mcpReq.signal, frames)
        : "reviewProposal" in input && proposal
          ? { request: "guidedPlanDigest" in input ? { ...original!.request, ...proposal }
            : { ...proposal, render: input.render, fcpxml: input.fcpxml } as HeadlessRoughCutRequest }
          : { request: page?.request ?? input as unknown as HeadlessRoughCutRequest };
      if ("next" in prepared) {
        if (!("pendingRequest" in prepared)) return jsonResult({ ...prepared, delivery: selected?.intent });
        const { pendingRequest, ...response } = prepared;
        if (selected && pendingRequest) {
          extra.mcpReq.signal.throwIfAborted();
          pendingRequest.delivery = selected.intent;
          const digest = createHash("sha256").update(JSON.stringify(pendingRequest)).digest("hex");
          if (pendingOutputs.size >= 32) pendingOutputs.delete(pendingOutputs.keys().next().value!);
          pendingOutputs.set(digest, { request: pendingRequest, choice: selected.choice });
        }
        return jsonResult({ ...response, delivery: selected?.intent });
      }
      const { request } = prepared;
      if (selected) request.delivery = selected.intent;
      const preview = await projects.previewRoughCut(request, extra.mcpReq.signal, true, page);
      const sheet = preview.storyboard;
      if (sheet?.total && sheet.offset !== undefined && sheet.offset + sheet.samples.length < sheet.total) {
        const nextCursor = randomUUID();
        if (storyboardPages.size >= 128) storyboardPages.delete(storyboardPages.keys().next().value!);
        storyboardPages.set(nextCursor, { request, planDigest: preview.planDigest,
          offset: sheet.offset + sheet.samples.length, expiresAt: page?.expiresAt ?? Date.now() + 900_000 });
        Object.assign(sheet, { nextCursor });
      }
      if ("guided" in input || "reviewProposal" in input) {
        extra.mcpReq.signal.throwIfAborted();
        if (reviews.size >= 32) reviews.delete(reviews.keys().next().value!);
        if ("guidedPlanDigest" in input) pendingOutputs.delete(input.guidedPlanDigest);
        reviews.set(preview.planDigest, { request, choice: selected?.choice ?? original?.choice });
        Object.assign(preview, {
          projectId: request.projectId, sequenceId: request.sequenceId,
          ...("selection" in prepared ? prepared.selection : {}),
          ...("analysis" in prepared ? { compactReview: prepared.compactReview, analysis: prepared.analysis, verifiedContent: prepared.verifiedContent, missingActions: prepared.missingActions } : {}),
          ...("discovery" in prepared ? { discovery: prepared.discovery } : {}),
          progress: `Review ${preview.plan.shots.length} shots and requested outputs. No edits applied.`,
          next: { tool: "headless.rough-cut.execute", arguments: { planDigest: preview.planDigest },
            instruction: ("analysis" in prepared && !prepared.verifiedContent
              ? "Content is unverified. Inspect analysis and use compactReview where available. " : "")
              + "Check shot order, pacing and brief fit against source playback and the storyboard. "
              + "In this server session add approved=true only after explicit edit approval, or approved=false to cancel." },
        });
      }
      if (request.delivery) Object.assign(preview, {
        delivery: { ...reviewedDelivery(request, preview.planDigest, reviews.get(preview.planDigest)?.choice), preflight },
      });
      if (!preview.storyboard && preview.storyboardUnavailable) return jsonResult(preview);
      if (!preview.storyboard) throw new Error("HEADLESS_STORYBOARD_UNAVAILABLE: storyboard renderer returned no image");
      const { data, mimeType, ...metadata } = preview.storyboard;
      return { content: [
        { type: "text" as const, text: JSON.stringify({ ...preview, storyboard: { mimeType, ...metadata } }) },
        { type: "image" as const, data, mimeType },
      ] };
    } catch (error) {
      return sessionResult(async () => { throw error; });
    }
  });

  registerValidatedTool(server, "headless.rough-cut.execute", {
    description: "Execute a reviewed rough cut. For guided previews send only planDigest and approved in the same session. Keep delivery.outputs and follow next. Local completion never proves native success. False cancels. True commits after verifying the render and any requested XML. Full plan replay remains available. Execution history does not enter the headless.evidence ledger. Native handoff requires separate approval.",
    inputSchema: z.union([
      z.object({ approved: z.boolean(), planDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
      headlessRoughCutRequestSchema.extend({ approved: z.boolean(), planDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
    ]),
  }, async (input, extra) => sessionResult(async () => {
    const review = "projectId" in input ? undefined : reviews.get(input.planDigest);
    if (!("projectId" in input) && !review) throw new Error("GUIDED_REVIEW_UNAVAILABLE: preview again in this session");
    if (review) {
      reviews.delete(input.planDigest);
      for (const [key, page] of storyboardPages) if (page.planDigest === input.planDigest) storyboardPages.delete(key);
      if (!input.approved) return { status: "cancelled", delivery: reviewedDelivery(review.request, input.planDigest, "cancelled"), progress: "Review discarded. No edits applied.", next: null };
      for (const shot of review.request.plan.shots) await verifyLocalMediaSource(shot.sourceIdentity, extra.mcpReq.signal);
    }
    const request = { ...review?.request, ...input } as unknown as HeadlessRoughCutExecutionRequest;
    try {
      const executed = await requireHeadlessProjects().executeRoughCut(request, extra.mcpReq.signal);
      sessionEvidence.invalidate(request.projectId, request.sequenceId);
      return {
        ...executed,
        ...(review ? {
          status: "local-complete", progress: "Edit committed and requested local outputs verified. No native delivery.",
          ...(review.request.delivery && review.choice
            ? await completedDelivery(executed, review.request.delivery, review.choice, options) : { next: null }),
        } : {}),
        sessionEvidence: {
          tracked: false,
          scope: "rough-cut-execution-record" as const,
          notice: "Recorded in persisted rough-cut execution history, not in the headless.evidence same-process ledger.",
        },
      };
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError
        || (error instanceof Error && error.message.startsWith("HEADLESS_ROUGH_CUT_HISTORY_UNCONFIRMED:"))) {
        sessionEvidence.invalidate(request.projectId, request.sequenceId);
      }
      throw error;
    }
  }));

  registerValidatedTool(server, "headless.render.inspect", {
    description: "Inspect a persisted headless render record, provenance, and independent verification evidence.",
    inputSchema: { renderId: z.string().min(1) },
  }, async ({ renderId }) => sessionResult(() => requireHeadlessProjects().inspectRender(renderId)));

  registerValidatedTool(server, "headless.render.reverify", {
    description: "Recheck current artifact bytes against a historical headless render record. This does not authenticate the record, approved edits, brief conformance, or native execution.",
    inputSchema: { renderId: z.string().min(1) },
  }, async ({ renderId }) => sessionResult(() => requireHeadlessProjects().reverifyRender(renderId)));

  registerValidatedTool(server, "headless.render.frames", {
    description: "Review actual frames or a short local motion excerpt from a reverified headless render without editing the project.",
    inputSchema: { renderId: z.string().min(1),
      motion: renderMotionSchema.optional().describe("Review a cut at centerSeconds with radiusSeconds up to 1, expectedRevision and artifactDigest from reverify observation.revision and observation.fileDigest. Returns ordered stills and separate local playback availability."),
      times: z.array(z.number().finite().nonnegative()).min(1).max(12).optional(), titleOffset: z.number().int().nonnegative().optional(), titlePhase: z.enum(["early", "middle", "late"]).optional() },
  }, async ({ renderId, motion, times, titleOffset, titlePhase }, extra) => {
    try {
      if (motion) {
        if (times || titleOffset !== undefined || titlePhase) throw new Error("MOTION_INVALID: use motion alone with renderId");
        return await reviewMotion(requireHeadlessProjects(), options.frameReview, options.decodeMotion, { renderId, ...motion }, extra.mcpReq.signal);
      }
      const { images, ...metadata } = await requireHeadlessProjects().renderFrames(renderId, { times, titleOffset, titlePhase }, extra.mcpReq.signal);
      return { content: [{ type: "text" as const, text: JSON.stringify(metadata) }, ...images.map((image) => ({ type: "image" as const, ...image }))] };
    } catch (error) { return sessionResult(async () => { throw error; }); }
  });

  server.registerTool("editor.inspect", {
    description: "Read editor identity and machine-readable capabilities before selecting an editing path.",
  }, async () => {
    const inspected = await inspectMcpEditor(runtime, options);
    const capabilities = inspected.capabilities as RuntimeCapabilities & {
      editor: RuntimeCapabilities["editor"] & { artifactPublish?: boolean };
    };
    return jsonResult({
      ...inspected,
      capabilities: {
        ...capabilities,
        editor: {
          ...capabilities.editor,
          artifactPublish: Boolean(
            capabilities.editor.artifactPublish ?? capabilities.editor.timelinePublishNewProject,
          ),
        },
      },
    });
  });

  registerValidatedTool(server, "editing.intent.resolve", {
    description: "Map a supported natural-language editing request to one explicit operation without executing it.",
    inputSchema: { request: z.string().trim().min(1) },
  }, async ({ request }) => jsonResult(resolveEditingIntent(request, {
    availableCapabilities: nativeMediaIntentCapabilities(options.nativeEditor),
  })));

  registerValidatedTool(server, "editing.route", {
    description: "Check capability without executing an edit. For headless timeline.edit supply editType. Stop on unavailable. A headed path or external renderer requires explicit selection.",
    inputSchema: {
      operation: z.enum([
        "project.list",
        "project.select",
        "project.inspect",
        "timeline.inspect",
        "editor.live.inspect",
        "timeline.edit",
        "artifact.edit",
        "timeline.mask.add",
        "editor.native.edit",
        "editor.native.picture-in-picture",
        "timeline.publish.new-project",
        "timeline.export",
      ]),
      fallback: z.enum(["none", "external-renderer"]).optional().default("none"),
      path: z.enum(["headless", "headed"]).optional(),
      editType: z.enum(EDITING_ROUTE_EDIT_TYPES).optional().describe("Required for headless timeline.edit. Use the concrete Timeline IR operation type."),
    },
  }, async ({ operation, fallback, path, editType }) => {
    const headlessOnly = fallback === "none"
      && (path === "headless" || (Boolean(options.headlessProjects) && operation === "timeline.edit" && path !== "headed"));
    const context = headlessOnly
      ? { connection: { state: "disconnected" }, ...headlessRoutingContext(options) } as EditorRoutingContext
      : await editingRouteContext(runtime, options);
    return jsonResult(resolveEditingRoute({
      operation,
      fallback,
      ...(path ? { path } : {}),
      ...(editType ? { editType } : {}),
    }, context));
  });

  registerValidatedTool(server, "editing.duration.plan", {
    description: "Plan requested duration against unique footage and return explicit quality-preserving alternatives without editing.",
    inputSchema: durationPolicyInputSchema,
  }, async (request) => jsonResult(runtime.planDuration(request)));

  registerValidatedTool(server, "editor.native.inspect", {
    description: "Inspect the active Final Cut selection/playhead before a native UI edit.",
    inputSchema: {},
  }, async (_args, extra) => jsonResult(options.nativeEditor
    ? await options.nativeEditor.inspect({ signal: extra.mcpReq.signal })
    : { available: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "Final Cut native writes are not configured" } }));

  registerValidatedTool(server, "editor.native.focus", {
    description: "Activate Final Cut Pro and focus its timeline without changing project or timeline content.",
    inputSchema: {},
  }, async (_args, extra) => jsonResult(options.nativeEditor
    ? await options.nativeEditor.focusTimeline({ signal: extra.mcpReq.signal })
    : { available: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "Final Cut native writes are not configured" } }));

  registerValidatedTool(server, "editor.native.media.import", {
    description: "Import one approved local file. Source-capable Final Cut automation requires expectedImportTarget and the lowercase SHA-256 expectedSourceDigest.",
    inputSchema: { path: z.string().min(1), expectedImportTarget: nativeImportTargetSchema.optional(), expectedSourceDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() },
  }, async ({ path, expectedImportTarget, expectedSourceDigest }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media import is not configured");
    if (builtinImportUnavailable) {
      await options.canonicalRecovery?.assertClear();
      return nativeMediaImportErrorResult(new NativeFinalCutMediaImportError(
        "CAPABILITY_UNAVAILABLE", "native media import requires independently observed original source binding",
        { stage: "pre-import-browser-discovery", elapsedMs: 0, stageElapsedMs: 0, partialImportPossible: false },
      ));
    }
    try {
      return jsonResult(await options.nativeEditor.importMedia(path, { signal: extra.mcpReq.signal, ...(expectedSourceDigest ? { expectedSourceDigest } : {}), ...(expectedImportTarget ? { expectedImportTarget } : {}) }));
    } catch (error) {
      return nativeMediaImportErrorResult(error);
    }
  });

  registerValidatedTool(server, "editor.native.media.directory.preview", {
    description: "Enumerate supported top-level video files in a local directory without mutating Final Cut and return an expiring import preview.",
    inputSchema: { path: z.string().trim().min(1), expectedImportTarget: nativeImportTargetSchema.optional() },
  }, async ({ path, expectedImportTarget }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media import is not configured");
    return jsonResult(await options.nativeEditor.previewImportMediaDirectory(path, { signal: extra.mcpReq.signal, ...(expectedImportTarget ? { expectedImportTarget } : {}) }));
  });

  registerValidatedTool(server, "editor.native.media.directory.execute", {
    description: "Import every file from a directory preview after explicit confirmation and return per-file stable media handles or failures.",
    inputSchema: { previewToken: z.string().min(1), confirm: z.literal(true) },
  }, async ({ previewToken, confirm }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media import is not configured");
    if (builtinImportUnavailable) {
      await options.canonicalRecovery?.assertClear();
      return nativeMediaImportErrorResult(new NativeFinalCutMediaImportError(
        "CAPABILITY_UNAVAILABLE", "native media import requires independently observed original source binding",
        { stage: "pre-import-browser-discovery", elapsedMs: 0, stageElapsedMs: 0, partialImportPossible: false },
      ));
    }
    return jsonResult(await options.nativeEditor.executeImportMediaDirectory(previewToken, confirm, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.edit", {
    description: "Apply a guarded native Final Cut UI edit to the active selection or playhead.",
    inputSchema: nativeEditToolInputSchema,
  }, async (input, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native writes are not configured");
    const operation = nativeEditSchema.parse(input);
    return nativeMutationResult(() => options.nativeEditor!.edit(operation, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.disposable.preview", {
    description: "Preview a disposable native Final Cut rename after canonical target, revision, and native preflight checks.",
    inputSchema: disposableNativePreviewSchema,
  }, async ({ clipId, name, baseRevision }) => {
    if (!options.disposableNative) throw new Error("CAPABILITY_UNAVAILABLE: disposable native edit is not configured");
    return jsonResult(await options.disposableNative.preview({ clipId, name, baseRevision }));
  });

  registerValidatedTool(server, "editor.native.disposable.execute", {
    description: "Execute a disposable native Final Cut edit and return canonical diff, verification, and rollback state.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.disposableNative) throw new Error("CAPABILITY_UNAVAILABLE: disposable native edit is not configured");
    return jsonResult(await options.disposableNative.execute(previewToken));
  });

  registerValidatedTool(server, "editor.native.disposable.undo", {
    description: "Undo a verified disposable native Final Cut edit and verify canonical restoration.",
    inputSchema: { operationId: z.string().min(1) },
  }, async ({ operationId }) => {
    if (!options.disposableNative) throw new Error("CAPABILITY_UNAVAILABLE: disposable native edit is not configured");
    return jsonResult(await options.disposableNative.undo(operationId));
  });

  registerValidatedTool(server, "editor.native.operation.submit", {
    description: "Accept a previewed native Final Cut operation as a resumable job without waiting for headed readiness.",
    inputSchema: nativeOperationSessionSubmitSchema,
  }, async (request) => {
    if (!options.nativeOperationSession) throw new Error("CAPABILITY_UNAVAILABLE: native operation session is not configured");
    return jsonResult(await options.nativeOperationSession.submit(request));
  });

  registerValidatedTool(server, "editor.native.operation.status", {
    description: "Poll a resumable native Final Cut operation for readiness, completion, verification, and restoration evidence.",
    inputSchema: nativeOperationSessionJobSchema,
  }, async ({ jobId }) => {
    if (!options.nativeOperationSession) throw new Error("CAPABILITY_UNAVAILABLE: native operation session is not configured");
    return jsonResult(await options.nativeOperationSession.status(jobId));
  });

  registerValidatedTool(server, "editor.native.operation.retry", {
    description: "Retry a waiting native Final Cut operation after the required headed session becomes ready.",
    inputSchema: nativeOperationSessionJobSchema,
  }, async ({ jobId }) => {
    if (!options.nativeOperationSession) throw new Error("CAPABILITY_UNAVAILABLE: native operation session is not configured");
    return jsonResult(await options.nativeOperationSession.retry(jobId));
  });

  registerValidatedTool(server, "editor.native.operation.cancel", {
    description: "Cancel a pending native Final Cut operation or report recovery when mutation has already started.",
    inputSchema: nativeOperationSessionJobSchema,
  }, async ({ jobId }) => {
    if (!options.nativeOperationSession) throw new Error("CAPABILITY_UNAVAILABLE: native operation session is not configured");
    return jsonResult(await options.nativeOperationSession.cancel(jobId));
  });

  registerValidatedTool(server, "editor.native.title.add.preview", {
    description: "Preview adding an installed Final Cut title at the live playhead or an explicit timeline range.",
    inputSchema: nativeTitlePreviewSchema,
  }, async ({ assetId, text, start, duration }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native title placement is not configured");
    const asset = await resolveNativeTitleAsset(runtime, assetId);
    return jsonResult(await options.nativeEditor.previewTitleAdd({ asset, text, start, duration }, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.title.add.execute", {
    description: "Execute a previously previewed native Final Cut title placement and return its verification and Undo handle.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native title placement is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeTitleAdd(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.picture-in-picture.preview", {
    description: "Preview connecting selected Final Cut Browser video to a stable timeline occurrence with verified transform properties.",
    inputSchema: nativePictureInPicturePreviewSchema,
  }, async (request, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native picture-in-picture placement is not configured");
    await requireEditingRoute(runtime, options, "editor.native.picture-in-picture");
    return jsonResult(await options.nativeEditor.previewPictureInPicture(request, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.picture-in-picture.execute", {
    description: "Execute a native Final Cut picture-in-picture preview and return transform readback, revision, and Undo verification.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native picture-in-picture placement is not configured");
    await requireEditingRoute(runtime, options, "editor.native.picture-in-picture");
    return nativeMutationResult(() => options.nativeEditor!.executePictureInPicture(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.transition.search", {
    description: "Search the visible Final Cut Transitions browser and return only transitions with stable native identities.",
    inputSchema: { query: z.string().trim().min(1) },
  }, async ({ query }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native transition discovery is not configured");
    const matches = await options.nativeEditor.searchTransitions(query, { signal: extra.mcpReq.signal });
    for (const match of matches) {
      nativeTransitionAssets.set(match.id, match);
      nativeTransitionAssets.set(`final-cut:transition:${match.identity}`, match);
    }
    return jsonResult(matches);
  });

  registerValidatedTool(server, "editor.native.transition.add.preview", {
    description: "Preview adding a discovered native transition between two adjacent occurrence handles at an exact duration.",
    inputSchema: nativeTransitionPreviewSchema,
  }, async ({ assetId, beforeOccurrenceHandle, afterOccurrenceHandle, duration }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native transition placement is not configured");
    const asset = await resolveNativeTransitionAsset(runtime, options.nativeEditor, assetId, nativeTransitionAssets, extra.mcpReq.signal);
    return jsonResult(await options.nativeEditor.previewTransitionAdd({
      asset,
      beforeOccurrenceHandle,
      afterOccurrenceHandle,
      duration,
    }, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.transition.add.execute", {
    description: "Execute a previously previewed native transition placement and return verified revision and Undo state.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native transition placement is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeTransitionAdd(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.mask.preview", {
    description: "Preview adding a bounded native Final Cut Draw Mask to one located occurrence without mutating the timeline.",
    inputSchema: nativeMaskPreviewSchema,
  }, async ({ occurrenceHandle, mask }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native masking is not configured");
    return jsonResult(await options.nativeEditor.previewMask({ occurrenceHandle, mask }, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.mask.execute", {
    description: "Execute a previously previewed native Draw Mask and return readback verification and native Undo state.",
    inputSchema: { previewToken: z.string().trim().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native masking is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeMask(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.undo", {
    description: "Undo a previously accepted native Final Cut UI edit using Final Cut's native Undo command.",
    inputSchema: { operationId: z.string().min(1) },
  }, async ({ operationId }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native writes are not configured");
    return jsonResult(await options.nativeEditor.undo(operationId, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.search", {
    description: "Search the active Final Cut Browser by literal text and return short-lived media handles; wildcard operators are unsupported.",
    inputSchema: { query: z.string().min(1) },
  }, async ({ query }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media search is not configured");
    const queryError = nativeMediaSearchQueryError(query);
    if (queryError) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify(queryError) }],
      };
    }
    return jsonResult(await options.nativeEditor.searchMedia(query, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.select", {
    description: "Select one live Final Cut Browser media result using its short-lived handle.",
    inputSchema: { mediaHandle: z.string().min(1) },
  }, async ({ mediaHandle }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media selection is not configured");
    return jsonResult(await options.nativeEditor.selectMedia(mediaHandle, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.append.preview", {
    description: "Preview appending the selected Final Cut Browser media to the end of the active timeline.",
    inputSchema: { mediaHandle: z.string().min(1) },
  }, async ({ mediaHandle }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media append is not configured");
    return jsonResult(await options.nativeEditor.previewAppendMedia(mediaHandle, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.append.execute", {
    description: "Execute a previously previewed append of selected Final Cut Browser media.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media append is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeAppendMedia(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.append.selected.preview", {
    description: "Preview appending the currently selected Final Cut Browser media to the end of the active timeline.",
    inputSchema: {},
  }, async (_args, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native selected-media append is not configured");
    return jsonResult(await options.nativeEditor.previewAppendSelectedMedia({ signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.append.selected.execute", {
    description: "Execute a previously previewed append of the currently selected Final Cut Browser media.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native selected-media append is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeAppendSelectedMedia(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.insert.preview", {
    description: "Preview inserting the selected Final Cut Browser media at the current playhead.",
    inputSchema: { mediaHandle: z.string().min(1) },
  }, async ({ mediaHandle }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media insert is not configured");
    return jsonResult(await options.nativeEditor.previewInsertMedia(mediaHandle, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.insert.execute", {
    description: "Execute a previously previewed insertion of selected Final Cut Browser media at the playhead.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media insert is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeInsertMedia(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.timeline.locate", {
    description: "Locate matching occurrences of a live Browser media result in the active Final Cut timeline.",
    inputSchema: { mediaHandle: z.string().min(1) },
  }, async ({ mediaHandle }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut timeline occurrence location is not configured");
    return jsonResult(await options.nativeEditor.locateOccurrence(mediaHandle, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.media.target", {
    description: "Search Final Cut's Browser and target exactly one timeline occurrence with a deterministic live playhead.",
    inputSchema: { query: z.string().min(1) },
  }, async ({ query }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native media targeting is not configured");
    return jsonResult(await options.nativeEditor.targetMedia(query, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.blade.preview", {
    description: "Prepare a short-lived confirmation token for a Blade-at-playhead operation.",
    inputSchema: { occurrenceHandle: z.string().min(1) },
  }, async ({ occurrenceHandle }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native Blade is not configured");
    return jsonResult(await options.nativeEditor.previewBlade(occurrenceHandle, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.blade.execute", {
    description: "Execute a previously previewed Blade-at-playhead operation in Final Cut Pro.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native Blade is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeBlade(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.delete-range.preview", {
    description: "Preview a destructive ripple-delete of an explicit rational time range from the Final Cut primary storyline.",
    inputSchema: { start: rationalTimeSchema, end: rationalTimeSchema },
  }, async ({ start, end }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native range deletion is not configured");
    return jsonResult(await options.nativeEditor.previewDeleteRange({ start, end }, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.delete-range.execute", {
    description: "Execute a previously previewed primary-storyline ripple-delete range operation in Final Cut Pro.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native range deletion is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeDeleteRange(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.trim-to-duration.preview", {
    description: "Preview a destructive operation that preserves the beginning of the Final Cut sequence and removes everything after the requested rational duration.",
    inputSchema: { duration: rationalTimeSchema },
  }, async ({ duration }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native duration trimming is not configured");
    return jsonResult(await options.nativeEditor.previewTrimToDuration(duration, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "editor.native.trim-to-duration.execute", {
    description: "Execute a previously previewed trim-to-duration operation in Final Cut Pro.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }, extra) => {
    if (!options.nativeEditor) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native duration trimming is not configured");
    return nativeMutationResult(() => options.nativeEditor!.executeTrimToDuration(previewToken, { signal: extra.mcpReq.signal }));
  });

  registerValidatedTool(server, "artifact.publish.preview", {
    description: "Prepare an experimental, opt-in native handoff from a verified artifact without opening Final Cut. Keep resume and deliveryProgress with this one job. Verify prerequisites before separate native approval.",
    inputSchema: z.object({
      artifactPath: z.string().trim().min(1),
      targetLibraryPath: z.string().trim().min(1),
      transactionId: z.string().min(1).optional(),
      headlessExecutionId: z.string().min(1).optional(),
    }).strict(),
  }, async ({ artifactPath, targetLibraryPath, transactionId, headlessExecutionId }) => {
    if (!options.projectPublisher) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH and native writes");
    if (Boolean(transactionId) === Boolean(headlessExecutionId)) {
      throw new Error("PUBLISH_SOURCE_REQUIRED: provide exactly one of transactionId or headlessExecutionId");
    }
    let sourceTransactionId: string;
    let artifactDigest: string;
    let sourceProof: Awaited<ReturnType<HeadlessProjectWorkflow["verifyPublishableRoughCut"]>> | undefined;
    if (headlessExecutionId) {
      sourceProof = await requireHeadlessProjects().verifyPublishableRoughCut(headlessExecutionId, artifactPath);
      if (sourceProof.delivery && (sourceProof.delivery.mode !== "automatic"
        || sourceProof.delivery.targetLibraryPath !== targetLibraryPath)) {
        throw new Error("PUBLISH_TARGET_MISMATCH: use the approved automatic destination. Do not switch handoff routes.");
      }
      sourceTransactionId = sourceProof.sourceTransactionId;
      artifactDigest = sourceProof.artifactDigest;
    } else {
      const transaction = runtime.getTransaction(transactionId!);
      if (transaction.target?.kind !== "artifact" || transaction.target.artifactPath !== artifactPath) {
        throw new Error(`PUBLISH_TARGET_MISMATCH: transaction ${transactionId} is not verified for artifact ${artifactPath}`);
      }
      if (!transaction.artifactDigest) {
        throw new Error(`PUBLISH_SOURCE_CHANGED: transaction ${transactionId} has no immutable artifact digest`);
      }
      const verification = await runtime.verifyTransaction(transactionId!);
      if (!verification.passed) throw new Error(`FINAL_CUT_PUBLISH_VALIDATION_FAILED: source transaction ${transactionId} did not pass verification`);
      sourceTransactionId = transactionId!;
      artifactDigest = transaction.artifactDigest;
    }

    const job = await options.projectPublisher.preparePublish({
      sourceTransactionId,
      artifactPath,
      artifactDigest,
      targetLibraryPath,
    });
    return jsonResult({ ...publishProgress(job, job.jobId, sourceProof), ...(sourceProof ? { sourceProof, resume: resumeReference(job, sourceProof) } : {}) });
  });

  async function publishResponse(job: Parameters<typeof publishProgress>[0], jobId: string) {
    if (job.state === "awaiting-user" && (!options.inspectPublishRecord || !verifyOwned || !options.inspectConsole || options.processMode !== "headed")) {
      const blocked = inspectionOnly(jobId);
      return withDelivery(jsonResult({ ...blocked, nextAction: "inspect" }), blocked.deliveryGuidance);
    }
    const proof = job.sourceTransactionId?.startsWith("headless-rough-cut:") && options.headlessProjects
      ? await options.headlessProjects.verifyPublishableRoughCutTransaction({
          sourceTransactionId: job.sourceTransactionId, artifactPath: job.sourcePath, artifactDigest: job.artifactDigest,
        }).catch(() => undefined) : undefined;
    if (job.sourceTransactionId?.startsWith("headless-rough-cut:") && options.headlessProjects && (!proof
      || (proof.delivery && (proof.delivery.mode !== "automatic" || proof.delivery.targetLibraryPath !== job.targetLibraryPath)))) {
      const blocked = inspectionOnly(jobId);
      return withDelivery(jsonResult({ ...blocked, jobId, nativeVerified: false, retryable: false, nextAction: "inspect",
        next: { tool: "editor.native.recovery.evidence.inspect", arguments: {},
          instruction: "The approved execution or destination could not be revalidated. Retain this job. Do not dispatch." } }),
        blocked.deliveryGuidance);
    }
    const progress = publishProgress(job, jobId, proof);
    if (options.inspectPublishRecord && job.sourceTransactionId?.startsWith("headless-rough-cut:")
      && (job.state === "verification-pending" || job.state === "awaiting-user") && deliveryGuidance(job).nextAction === "confirm-verification") {
      return withDelivery(jsonResult({ ...progress, next: { tool: "editor.native.handoff.readiness",
        ...(proof ? { arguments: { resume: resumeReference(job, proof) } } : {}),
        instruction: "Pass the original preview resume alone before requesting readback approval. Never redispatch." } }), deliveryGuidance(job));
    }
    const prepared = progress.state === "awaiting-confirmation" && progress.nextAction === "confirm"
      && !progress.delivery && !progress.dispatchError && !progress.reconciliation && !progress.error
      && !("recoveryReservation" in progress);
    return withDelivery(jsonResult(progress), prepared ? undefined : deliveryGuidance(progress));
  }

  registerValidatedTool(server, "artifact.publish.execute", {
    description: "Dispatch a prepared native handoff with confirm=true. Dispatch does not prove project creation. With a retained reservation, never retry import. For awaiting-user, check the reviewed Save panel and record assistance separately. Only nextAction=confirm-verification permits same-job opening and headed readback with separate approval and confirmVerification=true.",
    inputSchema: z.object({
      jobId: z.string().trim().min(1),
      confirm: z.literal(true),
      confirmVerification: z.boolean().optional(),
      resume: resumeSchema.optional(),
      confirmAssistedSave: z.literal(true).optional().describe("Only after the reviewed Save and separate approval for opening and readback. Requires confirmVerification and, for headless projects, the original resume."),
    }).strict(),
  }, async ({ jobId, confirm, confirmVerification, resume, confirmAssistedSave }) => {
    if (resume || confirmAssistedSave) {
      const blocked = inspectionOnly(jobId);
      const stop = () => withDelivery(jsonResult(blocked), blocked.deliveryGuidance);
      if (!verifyOwned || !confirmVerification) return stop();
      let expected: FinalCutProjectPublishJob | undefined;
      if (resume) {
        if (jobId !== resume.jobId) return stop();
        const assessment = await inspectResume(options, resume, job => { expected = job; });
        if (!expected) return withDelivery(jsonResult(assessment), assessment.deliveryGuidance);
        if ((assessment.status === "awaiting-user") !== !!confirmAssistedSave) return stop();
      } else {
        expected = await inspectManagedSave(options, jobId).catch(() => undefined);
        if (!expected) return stop();
      }
      const pending = expected;
      try {
        const verified = await verifyOwned(pending, async () => {
          const readiness = options.projectPublisher?.inspectReadiness();
          if (options.processMode !== "headed" || await options.inspectConsole?.() !== "unlocked"
            || !options.projectPublisher?.isAvailable() || !readiness?.available || !readiness.targetBindingAvailable) throw new Error("PUBLISH_VERIFICATION_UNAVAILABLE");
          await assertRequiredBuildAlignment(runtime, options);
          if (!sameStoredJob(await inspectRecord(options, jobId), durablePublishJob(pending))) throw new Error("PUBLISH_JOB_CHANGED");
        });
        if (verified.state === "verified" && (!sameStoredJob(await inspectRecord(options, jobId), verified)
          || (resume && (await inspectResume(options, resume)).status !== "historical"))) return stop();
        if (pending.state === "awaiting-user" && verified.state !== "verified") {
          return publishResponse({ ...verified, nextAction: "inspect", retryable: false }, jobId);
        }
        return publishResponse(verified, jobId);
      } catch { return stop(); }
    }
    if (options.inspectPublishRecord) {
      const saved = await inspectRecord(options, jobId);
      if (!saved || (saved.assisted && saved.state === "verification-pending") || (confirmVerification && saved.state !== "verification-pending")
        || (saved.state === "verification-pending" && (!confirmVerification || saved.sourceTransactionId.startsWith("headless-rough-cut:")))
        || saved.state === "verified" || saved.state === "failed") {
        const blocked = inspectionOnly(jobId);
        return withDelivery(jsonResult(blocked), blocked.deliveryGuidance);
      }
    }
    if (!options.projectPublisher) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH and native writes");
    if (!publishRouteIsGuarded && options.projectPublisher.isAvailable() && requiresHeadedPublishingRoute(options.projectPublisher)) {
      await requireEditingRoute(runtime, options, "timeline.publish.new-project");
    }
    return publishResponse(await options.projectPublisher.executePublishJob(jobId, confirm, confirmVerification), jobId);
  });

  registerValidatedTool(server, "artifact.publish.status", {
    description: "Read publish state without opening Final Cut or retrying. For guided jobs compare deliveryProgress.lastVerifiedStage with the destination. For nextAction=inspect, use editor.native.recovery.evidence.inspect and retain the reservation. Restart does not transfer verification ownership.",
    inputSchema: { jobId: z.string().trim().min(1) },
  }, async ({ jobId }) => {
    if (!options.projectPublisher) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH and native writes");
    return publishResponse(await options.projectPublisher.loadPublishJob(jobId), jobId);
  });

  registerValidatedTool(server, "artifact.publish", {
    description: "Experimental direct import; explicitly confirm both creation and headed readback for this artifact. Dispatch alone does not prove project creation.",
    inputSchema: artifactPublishInputSchema,
  }, async ({ artifactPath, targetLibraryPath, transactionId, confirm, confirmVerification }) => {
    if (!options.projectPublisher) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH, native writes, live project verification, and a target-binding provider");
    if (!publishRouteIsGuarded) {
      if (!options.projectPublisher.isAvailable()) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH, native writes, live project verification, and a target-binding provider");
      if (requiresHeadedPublishingRoute(options.projectPublisher)) await requireEditingRoute(runtime, options, "timeline.publish.new-project");
    }
    const transaction = runtime.getTransaction(transactionId);
    if (transaction.target?.kind !== "artifact" || transaction.target.artifactPath !== artifactPath) {
      throw new Error(`PUBLISH_TARGET_MISMATCH: transaction ${transactionId} is not verified for artifact ${artifactPath}`);
    }
    if (!transaction.artifactDigest) {
      throw new Error(`PUBLISH_SOURCE_CHANGED: transaction ${transactionId} has no immutable artifact digest`);
    }
    const verification = await runtime.verifyTransaction(transactionId);
    if (!verification.passed) throw new Error(`FINAL_CUT_PUBLISH_VALIDATION_FAILED: source transaction ${transactionId} did not pass verification`);
    return jsonResult(await options.projectPublisher.publishNewProject({
      sourceTransactionId: transactionId,
      artifactPath,
      artifactDigest: transaction.artifactDigest,
      targetLibraryPath,
      confirm,
      confirmVerification,
    }));
  });

  registerValidatedTool(server, "timeline.publish.new-project", {
    description: "Experimental direct import of a verified artifact; explicitly confirm creation and headed readback before verified delivery.",
    inputSchema: {
      transactionId: z.string().min(1),
      targetLibraryPath: z.string().trim().min(1),
      confirm: z.literal(true),
      confirmVerification: z.boolean().optional(),
    },
  }, async ({ transactionId, targetLibraryPath, confirm, confirmVerification }) => {
    if (!options.projectPublisher) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH, native writes, live project verification, and a target-binding provider");
    if (!publishRouteIsGuarded) {
      if (!options.projectPublisher.isAvailable()) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project publishing requires FRAMEKIT_FCPXML_PATH, native writes, live project verification, and a target-binding provider");
      if (requiresHeadedPublishingRoute(options.projectPublisher)) await requireEditingRoute(runtime, options, "timeline.publish.new-project");
    }
    const transaction = runtime.getTransaction(transactionId);
    if (transaction.target?.kind !== "artifact") {
      throw new Error(`PUBLISH_TARGET_MISMATCH: transaction ${transactionId} is not verified for a managed artifact`);
    }
    if (!transaction.artifactDigest) {
      throw new Error(`PUBLISH_SOURCE_CHANGED: transaction ${transactionId} has no immutable artifact digest`);
    }
    const verification = await runtime.verifyTransaction(transactionId);
    if (!verification.passed) throw new Error(`FINAL_CUT_PUBLISH_VALIDATION_FAILED: source transaction ${transactionId} did not pass verification`);
    return jsonResult(await options.projectPublisher.publishNewProject({
      sourceTransactionId: transactionId,
      artifactPath: transaction.target.artifactPath,
      artifactDigest: transaction.artifactDigest,
      targetLibraryPath,
      confirm,
      confirmVerification,
    }));
  });

  registerValidatedTool(server, "timeline.export", {
    description: "Export the active Final Cut timeline to a local video file, wait for completion, verify its media metadata, and optionally bind the result to a verified edit transaction.",
    inputSchema: {
      outputPath: z.string().trim().min(1),
      preset: z.enum(["master", "web"]),
      overwrite: z.boolean().optional(),
      expected: exportExpectationSchema,
      transactionId: exportTransactionSchema,
    },
  }, async ({ outputPath, preset, overwrite, expected, transactionId }) => {
    if (!options.videoExporter?.isAvailable()) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut video export is not configured");
    const transaction = transactionId ? runtime.getTransaction(transactionId) : undefined;
    if (transactionId) {
      if (!transaction) throw new Error(`FINAL_CUT_EXPORT_TRANSACTION_INVALID: transaction ${transactionId} was not found`);
      if (transaction.status !== "VERIFIED") {
        throw new Error(`FINAL_CUT_EXPORT_TRANSACTION_INVALID: transaction ${transactionId} is not verified`);
      }
      const verification = await runtime.verifyTransaction(transactionId);
      if (!verification.passed) {
        throw new Error(`FINAL_CUT_EXPORT_TRANSACTION_INVALID: transaction ${transactionId} did not pass verification`);
      }
      const current = await runtime.inspectProject();
      if (current.projectId !== transaction.after.projectId
        || current.timeline.id !== transaction.after.timeline.id
        || current.revision.id !== transaction.after.revision.id
        || current.revision.sequence !== transaction.after.revision.sequence) {
        throw new Error(`TARGET_MISMATCH: transaction ${transactionId} is not for the active project and sequence`);
      }
    }
    const result = await options.videoExporter.exportVideo({ outputPath, preset, overwrite, expected });
    if (!transaction || !transactionId) return jsonResult(result);
    const currentAfterExport = await runtime.inspectProject();
    if (currentAfterExport.projectId !== transaction.after.projectId
      || currentAfterExport.timeline.id !== transaction.after.timeline.id
      || currentAfterExport.revision.id !== transaction.after.revision.id
      || currentAfterExport.revision.sequence !== transaction.after.revision.sequence) {
      throw new Error(`STALE_CONTEXT: transaction ${transactionId} changed while the export was running`);
    }
    return jsonResult({
      ...result,
      manifest: {
        schemaVersion: 1,
        transactionId,
        sourceRevision: transaction.after.revision,
        project: { id: transaction.after.projectId, name: transaction.after.projectName },
        sequence: { id: transaction.after.timeline.id, name: transaction.after.timeline.name },
        timelineDurationSeconds: transaction.after.timeline.duration,
        media: transaction.after.media.map((media) => ({
          mediaId: media.mediaId,
          ...(media.sourceDigest ? { sourceDigest: media.sourceDigest } : {}),
        })),
        output: {
          format: result.metadata.format,
          digest: result.metadata.outputDigest,
        },
      },
    });
  });

  registerValidatedTool(server, "context.inspect", {
    description: "Read editing context passively, or explicitly confirm a headed read for the expected project and sequence.",
    inputSchema: {
      confirmHeadedRead: z.boolean().optional(),
      expectedTarget: contextTargetSchema.optional(),
    },
  }, async ({ confirmHeadedRead, expectedTarget }) => sessionResult(async () => {
    if (!confirmHeadedRead) return runtime.inspectContext({ probeCanonicalSnapshot: false });
    if (!expectedTarget) throw new Error("EXPECTED_TARGET_REQUIRED: headed context read requires a project and sequence");
    const matches = (live: Awaited<ReturnType<typeof runtime.inspectLiveEditor>>) =>
      live.project?.id === expectedTarget.projectId && live.sequence?.id === expectedTarget.sequenceId;
    if (!matches(await runtime.inspectLiveEditor())) throw new Error("TARGET_MISMATCH: active project or sequence differs from expected target");
    const context = await runtime.inspectContext({ probeCanonicalSnapshot: true });
    if (!context.project) throw new Error("CAPABILITY_UNAVAILABLE: headed canonical context could not be read");
    if (!matches(await runtime.inspectLiveEditor()) ||
      context.project.projectId !== expectedTarget.projectId || context.project.timeline.id !== expectedTarget.sequenceId) {
      throw new Error("TARGET_MISMATCH: context target changed during headed read");
    }
    return context;
  }));

  registerValidatedTool(server, "context.changes", {
    description: "Read incremental timeline, live-state, and native-asset changes after a context revision.",
    inputSchema: {
      cursor: contextCursorSchema.optional(),
      revision: revisionValueSchema.optional(),
      sequence: z.number().int().nonnegative().optional(),
      waitMs: z.number().int().min(0).max(30_000).optional(),
    },
  }, async ({ cursor, revision, sequence, waitMs }) => {
    const after = cursor ?? revision ?? (sequence === undefined ? undefined : {
      id: `rev-${sequence}`,
      sequence,
      timestamp: new Date(sequence).toISOString(),
    });
    if (!after) throw new Error("INVALID_CONTEXT_CURSOR: cursor, revision, or sequence is required");
    return jsonResult(await runtime.contextChangesSince(after, waitMs ?? 0));
  });

  registerValidatedTool(server, "editor.live.inspect", {
    description: "Read observed live Final Cut state without requiring canonical timeline snapshot capability.",
    inputSchema: {},
  }, async () => {
    const inspected = await inspectMcpEditor(runtime, options);
    const capability = inspected.capabilities.families.observation.timeline;
    if (!capability.available) {
      return capabilityErrorResult("editor.live.inspect", "observation.timeline", capability);
    }
    try {
      return jsonResult(await runtime.inspectLiveEditor());
    } catch (error) {
      return capabilityUnavailableErrorResult(error);
    }
  });

  registerValidatedTool(server, "editor.live.changes", {
    description: "Read live Final Cut timeline change events after a revision; optionally wait for new events.",
    inputSchema: {
      sequence: z.number().int().nonnegative(),
      waitMs: z.number().int().min(0).max(30_000).optional(),
    },
  }, async ({ sequence, waitMs }) => jsonResult(await runtime.liveChangesSince({
    id: `rev-${sequence}`,
    sequence,
    timestamp: new Date(sequence).toISOString(),
  }, waitMs ?? 0)));

  registerValidatedTool(server, "timeline.inspect", {
    description: "Read a bound session baseline or perform an explicit canonical timeline resync after canonical capability checks.",
    inputSchema: timelineReadbackSchema,
  }, async ({ sessionId, requestedCanonical, finalVerification, confirmHeadedRead, expectedTarget }) => {
    if (sessionId) {
      const { stored, decision } = await prepareSessionReadback(sessionId, requestedCanonical, finalVerification);
      if (decision.route === "session" || decision.route === "fast-observation") {
        return jsonResult({
          sessionId,
          readback: decision,
          session: stored.document,
          timeline: stored.document.base,
        });
      }
      return inspectCanonicalReadForMcp(runtime, options, "timeline.inspect", confirmHeadedRead, expectedTarget,
        async () => {
          const resynced = await canonicalResyncSession(sessionId, stored.document.provider?.id);
          return { sessionId, readback: decision, snapshot: resynced.snapshot.timeline, session: resynced.session };
        },
        (result) => ({ sequenceId: result.snapshot.id }));
    }
    return inspectCanonicalReadForMcp(runtime, options, "timeline.inspect", confirmHeadedRead, expectedTarget,
      () => runtime.inspectTimeline(), (result) => ({ sequenceId: result.id }));
  });

  registerValidatedTool(server, "timeline.semantic.inspect", {
    description: "Enrich timeline occurrences with source-range-bound semantic speech, visual, and metadata context without mutating the timeline.",
    inputSchema: timelineSemanticContextQuerySchema.shape,
  }, async (query) => {
    const { confirmHeadedRead, expectedTarget, ...contextQuery } = query;
    return inspectCanonicalReadForMcp(runtime, options, "timeline.semantic.inspect", confirmHeadedRead, expectedTarget,
      () => runtime.inspectTimelineSemanticContext(contextQuery), (result) => ({ sequenceId: result.timelineId }));
  });

  registerValidatedTool(server, "timeline.frame.capture", {
    description: "Capture an image at an exact timeline position with project, sequence, clip, and optional visual-analysis metadata.",
    inputSchema: {
      position: rationalTimeSchema,
      analyze: z.boolean().optional(),
    },
  }, async ({ position, analyze }) => frameResult(await runtime.captureFrame(position, { analyze })));

  registerValidatedTool(server, "media.inspect", {
    description: "Read normalized context and available analysis for one media item.",
    inputSchema: { mediaId: z.string().min(1) },
  }, async ({ mediaId }) => jsonResult(await runtime.inspectMedia(mediaId)));

  registerValidatedTool(server, "media.search", {
    description: "Search normalized media references by id or source path.",
    inputSchema: { query: z.string() },
  }, async ({ query }) => {
    const inspected = await inspectMcpEditor(runtime, options);
    const capability = inspected.capabilities.families.observation.media;
    if (!capability.available) {
      return capabilityErrorResult("media.search", "observation.media", capability);
    }
    try {
      return jsonResult(await runtime.searchMedia(query));
    } catch (error) {
      return capabilityUnavailableErrorResult(error);
    }
  });

  registerValidatedTool(server, "media.index", {
    description: "Query analyzed media by semantic properties, source identity, capabilities, and usable ranges.",
    inputSchema: mediaIndexQuerySchema.shape,
  }, async (query) => jsonResult(await runtime.indexMedia(query)));

  registerValidatedTool(server, "visual.analyze", {
    description: "Analyze scenes, subjects, motion, and keyframes for one media item.",
    inputSchema: {
      mediaId: z.string().min(1),
      range: rangeSchema.optional(),
    },
  }, async ({ mediaId, range }) => jsonResult(await runtime.analyzeVisual(mediaId, range)));

  const planReferences = new DecisionPlanReferences();
  registerValidatedTool(server, "headless.decision.plan", {
    description: "Create a read-only plan for an existing placed occurrence using the accepted brief and pinned evidence. Always supply both caption and music, even for a single feature. Copy supplied settings exactly and omit absent optional fields. Use caption.wordCorrections for transcript fixes, music for a bed or agentCutProposals for pauses. Review planDigest before preview. Use the returned planRef for one preview when available. On an empty timeline, place media first using headless.edit.approved-preview and headless.edit.approved-execute with approval.",
    reuseDefinitions: true,
    inputSchema: z.object(decisionPlanSchema).describe(
      boundInputs + ' With substitution, for example, preserve "caption":"@caption" and "music":"@music" as entire values. Their options are already included. Include every supplied evidence reference (speechRef, vadRef or audioRef) and agentCutProposals intact. Omit absent fields.',
    ),
  }, async (input) => sessionResult(async () => {
    if (!options.headlessDecisionPlans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    const result = await options.headlessDecisionPlans.plan(input);
    const selection = input.takeReview?.selection;
    // A new explicit choice on this comparison retires the prior approval,
    // including a decision to keep all speech or reject the suggested change.
    if (selection && result.status === "available") {
      // Group IDs include the chosen policy. Compare the underlying sequence
      // span so changing guards cannot leave an older removal executable.
      const chosen = result.plan.decisions.find(item => item.kind === "take-review" && item.group.id === selection.groupId);
      if (!chosen || chosen.kind !== "take-review") throw new Error("TAKE_SELECTION_STALE: take comparison unavailable");
      for (const [token, previous] of decisionCutApprovals) {
        if (previous.planDigest !== result.plan.planDigest
          && chosen.group.range.start < previous.originalRange.end && previous.originalRange.start < chosen.group.range.end
          && previous.input.projectId === input.projectId && previous.input.timelineId === input.timelineId
          && previous.input.occurrenceId === input.occurrenceId && isDeepStrictEqual(previous.input.revision,input.revision)) {
          decisionCutApprovals.delete(token);
        }
      }
    }
    if (result.status !== "available") return result;
    const planRef = planReferences.issue(input, result.plan.planDigest);
    return planRef ? { ...result, planRef } : result;
  }));

  registerValidatedTool(server, "headless.analysis.review-speech", {
    description: "Save explicitly reviewed words for take comparison only. Use a current takeReview plan without selection. Reviewed words may extend overlapping speech edges by up to 350 ms. Original analysis stays unchanged. Replan and approve any edit separately.",
    reuseDefinitions:true,
    inputSchema:z.union([z.strictObject({...decisionReference,...speechReviewFields}),z.strictObject({...decisionReplay,...speechReviewFields})])
      .meta({required:["projectId","planDigest","reviewed","words"]}),
  }, async ({planDigest,words,reviewed:_reviewed,...request}) => sessionResult(async () => {
    if (!options.headlessDecisionPlans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    const input = planReferences.resolve(request,planDigest);
    const review = await options.headlessDecisionPlans.reviewSpeech(input,planDigest,words);
    return {review,notice:"Saved for this occurrence and revision. Re-run headless.decision.plan with takeReview before selecting a take."};
  }));

  const decisionCutApprovals = new Map<string, { input: HeadlessDecisionRequest; planDigest: string; candidateIndex: number;
    originalRange: { start: number; end: number }; editToken: string; expiresAt: number }>();
  const previewDecisionCut = async (input: HeadlessDecisionRequest, planDigest: string, candidateIndex: number) => {
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    const initial = await plans.plan(input);
    if (initial.status !== "available" || initial.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: review the current plan before previewing");
    const decision = initial.plan.decisions[candidateIndex];
    if (!decision || (decision.kind !== "cut" && decision.kind !== "agent-cut")) throw new Error("CUT_PREVIEW_UNAVAILABLE: select a reviewed cut decision");
    const service = requireHeadlessProjects();
    const before = await service.open(input.projectId);
    if (before.timeline.project.id !== input.projectId || before.timeline.sequence.id !== input.timelineId) throw new Error("STALE_DECISION_PLAN: target changed");
    const operations = reviewedCutOperations(before.timeline, decision.candidate, planDigest);
    const preview = await service.previewEdit(input.projectId, { schemaVersion: 1, expectedRevision: input.revision, operations }, input.timelineId);
    if (!samePreviewBase(before.timeline, preview.before.timeline)) throw new Error("STALE_DECISION_PLAN: project changed during preview");
    const current = await plans.plan(input);
    if (current.status !== "available" || current.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: inputs changed during preview");
    const after = await service.open(input.projectId);
    if (!samePreviewBase(after.timeline, preview.before.timeline)) throw new Error("STALE_DECISION_PLAN: project changed during preview");
    return { originalRange: decision.refinement?.original ?? decision.range,
      result: { scope: "headless-preview", planDigest, candidateIndex, preview,
        ...(decision.kind === "agent-cut" && decision.pacing ? {pacing:decision.pacing} : {}),
        notice: "Review only; this is not approval or native editing." } };
  };
  registerValidatedTool(server, "headless.decision.preview-cut", {
    description: `Preview one reviewed cut in a contiguous headless primary storyline without executing it. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: cutPreviewSchema,
  }, async ({ planDigest, candidateIndex, ...input }) => sessionResult(async () => (await previewDecisionCut(planReferences.resolve(input, planDigest), planDigest, candidateIndex)).result));
  registerValidatedTool(server, "headless.decision.approved-preview-cut", {
    description: `Prepare a single-use headless cut preview bound to the reviewed decision plan. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: cutPreviewSchema,
  }, async ({ planDigest, candidateIndex, ...request }) => sessionResult(async () => {
    const input = planReferences.resolve(request, planDigest);
    const { result: reviewed, originalRange } = await previewDecisionCut(input, planDigest, candidateIndex);
    const approved = await requireHeadlessProjects().previewApprovedEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.revision, operations: reviewed.preview.command.operations,
    }, input.timelineId);
    if (!samePreviewBase(approved.before.timeline, reviewed.preview.before.timeline)
      || timelineIrDigest(approved.after.timeline) !== timelineIrDigest(reviewed.preview.after.timeline)) throw new Error("STALE_DECISION_PLAN: approved preview differs from the reviewed proposal");
    await previewDecisionCut(input, planDigest, candidateIndex);
    const now = Date.now();
    // A freshly reviewed overlapping edit replaces the old approval scope.
    // Unrelated occurrences leave existing previews alone.
    for (const [token, entry] of decisionCutApprovals) {
      const superseded = (input.cutRefinement || entry.input.cutRefinement || input.pausePolicy || entry.input.pausePolicy
        || input.takeReview || entry.input.takeReview)
        && input.projectId === entry.input.projectId && input.timelineId === entry.input.timelineId
        && input.occurrenceId === entry.input.occurrenceId && isDeepStrictEqual(input.revision, entry.input.revision)
        && originalRange.start < entry.originalRange.end && entry.originalRange.start < originalRange.end
        && (entry.planDigest !== planDigest || entry.candidateIndex !== candidateIndex);
      if (entry.expiresAt <= now || superseded) decisionCutApprovals.delete(token);
    }
    while (decisionCutApprovals.size >= 256) decisionCutApprovals.delete(decisionCutApprovals.keys().next().value!);
    const previewToken = `decision-cut-${randomUUID()}`;
    decisionCutApprovals.set(previewToken, { input: structuredClone(input), planDigest, candidateIndex, originalRange: structuredClone(originalRange), editToken: approved.previewToken, expiresAt: now + 10 * 60 * 1000 });
    return { ...reviewed, previewToken };
  }));
  registerValidatedTool(server, "headless.decision.approved-execute-cut", {
    description: "Execute one separately approved, decision-bound headless cut; native Final Cut is not used.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), previewToken: z.string().min(1), approved: z.literal(true) },
  }, async ({ projectId, sequenceId, previewToken }) => sessionResult(async () => {
    const entry = decisionCutApprovals.get(previewToken);
    if (!entry || entry.expiresAt <= Date.now() || entry.input.projectId !== projectId || entry.input.timelineId !== sequenceId) {
      throw new Error("DECISION_PREVIEW_INVALID: token is unknown, expired or belongs to another target");
    }
    decisionCutApprovals.delete(previewToken);
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    try {
    const result = await plans.executeAcceptedPlan(entry.input, entry.planDigest, (lockedProject) =>
      requireHeadlessProjects().executeApprovedEdit(projectId, sequenceId, entry.editToken, lockedProject), async (edit, plan) => {
      const observed = await requireHeadlessProjects().open(projectId);
      const revision = observed.timeline.revision; const expected = edit.after.timeline.revision;
      if (observed.timeline.project.id !== projectId || observed.timeline.sequence.id !== sequenceId
        || revision.id !== expected.id || revision.sequence !== expected.sequence || revision.timestamp !== expected.timestamp
        || timelineIrDigest(observed.timeline) !== timelineIrDigest(edit.after.timeline)) {
        throw new Error("HEADLESS_DECISION_READBACK_MISMATCH: committed project differs from independent readback");
      }
      const decision = plan.decisions[entry.candidateIndex];
      if (!decision || (decision.kind !== "cut" && decision.kind !== "agent-cut")) throw new Error("HEADLESS_DECISION_READBACK_MISMATCH: reviewed cut is unavailable");
      verifyReviewedCutReadback(edit.before.timeline, observed.timeline, decision.candidate, entry.planDigest);
    });
    if (result.status === "applied") await trackApprovedEdit(projectId, sequenceId, result.edit, "approved-decision", entry.planDigest);
    else sessionEvidence.invalidate(projectId, sequenceId);
    return result;
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError) sessionEvidence.invalidate(projectId, sequenceId);
      throw error;
    }
  }));

  const decisionMusicApprovals = new Map<string, { input: HeadlessDecisionRequest; planDigest: string; editToken: string; expiresAt: number }>();
  const previewDecisionMusic = async (input: HeadlessDecisionRequest, planDigest: string) => {
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    const initial = await plans.plan(input);
    if (initial.status !== "available" || initial.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: review the current plan before previewing");
    const decision = initial.plan.decisions.find((item) => item.kind === "music-proposal");
    const placement = decision?.kind === "music-proposal" && decision.musicPlan.decision === "propose-music" ? decision.musicPlan.placement : undefined;
    const source = input.music.music;
    if (!placement || !source || !placement.range.startTime || !placement.range.durationTime || placement.targetLane < 1) {
      throw new Error("MUSIC_PREVIEW_UNAVAILABLE: an exact rational range and a positive headless audio track are required");
    }
    await verifyLocalMediaSource(source);
    const preview = await requireHeadlessProjects().previewEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.revision, operations: [{ type: "insert-occurrence", occurrence: {
        id: placement.occurrenceId, name: placement.occurrenceId, mediaId: placement.mediaId, role: "music", track: placement.targetLane,
        startTime: placement.range.startTime, durationTime: placement.range.durationTime,
        sourceStartTime: { value: "0", timescale: "1" }, gainDb: placement.gainDb,
      } }],
    }, input.timelineId);
    const frame = preview.before.timeline.sequence.frameDuration;
    const aligned = (time: { value: string; timescale: string }) =>
      (BigInt(time.value) * BigInt(frame.timescale)) % (BigInt(time.timescale) * BigInt(frame.value)) === 0n;
    if (!aligned(placement.range.startTime) || !aligned(placement.range.durationTime)) throw new Error("MUSIC_PREVIEW_UNAVAILABLE: placement must align to the sequence frame grid");
    await verifyLocalMediaSource(source);
    const current = await plans.plan(input);
    if (current.status !== "available" || current.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: inputs changed during preview");
    const after = await requireHeadlessProjects().open(input.projectId);
    if (!samePreviewBase(after.timeline, preview.before.timeline)) throw new Error("STALE_DECISION_PLAN: project changed during preview");
    return { scope: "headless-preview", planDigest, preview, notice: "Review only; this is not approval, native placement, or proof of dialogue audibility." };
  };
  registerValidatedTool(server, "headless.decision.preview-music", {
    description: `Preview the exact reviewed music proposal in the Framekit-owned headless timeline. This does not approve or execute an edit. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: musicPreviewSchema,
  }, async ({ planDigest, ...input }) => sessionResult(() => previewDecisionMusic(planReferences.resolve(input, planDigest), planDigest)));

  registerValidatedTool(server, "headless.decision.approved-preview-music", {
    description: `Prepare a single-use headless music preview bound to the reviewed decision plan. Execution requires separate approval. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: musicPreviewSchema,
  }, async ({ planDigest, ...request }) => sessionResult(async () => {
    const input = planReferences.resolve(request, planDigest);
    const reviewed = await previewDecisionMusic(input, planDigest);
    const approved = await requireHeadlessProjects().previewApprovedEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.revision, operations: reviewed.preview.command.operations,
    }, input.timelineId);
    if (!samePreviewBase(approved.before.timeline, reviewed.preview.before.timeline)
      || timelineIrDigest(approved.after.timeline) !== timelineIrDigest(reviewed.preview.after.timeline)) throw new Error("STALE_DECISION_PLAN: approved preview differs from the reviewed proposal");
    await previewDecisionMusic(input, planDigest);
    const now = Date.now();
    for (const [token, entry] of decisionMusicApprovals) if (entry.expiresAt <= now) decisionMusicApprovals.delete(token);
    while (decisionMusicApprovals.size >= 256) decisionMusicApprovals.delete(decisionMusicApprovals.keys().next().value!);
    const previewToken = `decision-music-${randomUUID()}`;
    decisionMusicApprovals.set(previewToken, { input: structuredClone(input), planDigest, editToken: approved.previewToken, expiresAt: now + 10 * 60 * 1000 });
    return { ...reviewed, previewToken };
  }));

  registerValidatedTool(server, "headless.decision.approved-execute-music", {
    description: "Execute one separately approved, decision-bound headless music preview; native Final Cut is not used.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), previewToken: z.string().min(1), approved: z.literal(true) },
  }, async ({ projectId, sequenceId, previewToken }) => sessionResult(async () => {
    const entry = decisionMusicApprovals.get(previewToken);
    if (!entry || entry.expiresAt <= Date.now() || entry.input.projectId !== projectId || entry.input.timelineId !== sequenceId) {
      throw new Error("DECISION_PREVIEW_INVALID: token is unknown, expired or belongs to another target");
    }
    decisionMusicApprovals.delete(previewToken);
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    try {
    const result = await plans.executeAcceptedPlan(entry.input, entry.planDigest, async (lockedProject) => {
      if (!entry.input.music.music) throw new Error("MUSIC_PREVIEW_UNAVAILABLE: registered music is required");
      await verifyLocalMediaSource(entry.input.music.music);
      return requireHeadlessProjects().executeApprovedEdit(projectId, sequenceId, entry.editToken, lockedProject);
    }, async (edit) => {
      const observed = await requireHeadlessProjects().open(projectId);
      const revision = observed.timeline.revision; const expected = edit.after.timeline.revision;
      if (observed.timeline.project.id !== projectId || observed.timeline.sequence.id !== sequenceId
        || revision.id !== expected.id || revision.sequence !== expected.sequence || revision.timestamp !== expected.timestamp
        || timelineIrDigest(observed.timeline) !== timelineIrDigest(edit.after.timeline)) {
        throw new Error("HEADLESS_DECISION_READBACK_MISMATCH: committed project differs from independent readback");
      }
    });
    if (result.status === "applied") await trackApprovedEdit(projectId, sequenceId, result.edit, "approved-decision", entry.planDigest);
    else sessionEvidence.invalidate(projectId, sequenceId);
    return result;
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError) sessionEvidence.invalidate(projectId, sequenceId);
      throw error;
    }
  }));

  const decisionCaptionApprovals = new Map<string, { input: HeadlessDecisionRequest; planDigest: string; editToken: string; expiresAt: number }>();
  const previewDecisionCaptions = async (input: HeadlessDecisionRequest, planDigest: string, replaceTitleIds: string[] = []) => {
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    const initial = await plans.plan(input);
    if (initial.status !== "available" || initial.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: review the current plan before previewing");
    const captions = initial.plan.decisions.filter((item) => item.kind === "caption");
    if (!captions.length || captions.some((item) => !item.range.startTime || !item.range.durationTime)) {
      throw new Error("CAPTION_PREVIEW_UNAVAILABLE: exact reviewed caption ranges are required");
    }
    const service = requireHeadlessProjects();
    const font = service.selectTitleFont(captions.map((item) => item.group.lines.join("\n")));
    const proposed = captions.map((item, index) => ({
      id: `decision-caption-${planDigest.slice(7, 23)}-${index}`, text: item.group.lines.join("\n"),
      startTime: item.range.startTime!, durationTime: item.range.durationTime!, lane: 1, font: structuredClone(font),
    }));
    const opened = await service.open(input.projectId);
    const originalDurations = input.caption.readability?.retimeExisting
      ? captions.map((item) => item.group.readability?.originalRange.durationTime) : undefined;
    const { operations, replacedTitleIds } = prepareCaptionOperations(opened.timeline.sequence.titles ?? [], proposed, replaceTitleIds, originalDurations);
    const preview = await service.previewEdit(input.projectId, { schemaVersion: 1, expectedRevision: input.revision, operations }, input.timelineId);
    if (!samePreviewBase(opened.timeline, preview.before.timeline)) throw new Error("STALE_DECISION_PLAN: project changed during caption replacement preview");
    const frame = preview.before.timeline.sequence.frameDuration;
    const aligned = (time: { value: string; timescale: string }) =>
      (BigInt(time.value) * BigInt(frame.timescale)) % (BigInt(time.timescale) * BigInt(frame.value)) === 0n;
    if (proposed.some((title) => !aligned(title.startTime) || !aligned(title.durationTime))) {
      throw new Error("CAPTION_PREVIEW_UNAVAILABLE: captions must align to the sequence frame grid");
    }
    const current = await plans.plan(input);
    if (current.status !== "available" || current.plan.planDigest !== planDigest) throw new Error("STALE_DECISION_PLAN: inputs changed during preview");
    const after = await service.open(input.projectId);
    if (!samePreviewBase(after.timeline, preview.before.timeline)) throw new Error("STALE_DECISION_PLAN: project changed during preview");
    return { scope: "headless-preview", planDigest, preview, replacedTitleIds,
      ...(input.caption.insertions?.length ? { insertions: captions.flatMap((item) => item.group.insertion ? [item.group.insertion] : []) } : {}),
      ...(input.caption.readability ? { readability: captions.map((item) => item.group.readability) } : {}),
      notice: originalDurations ? "Review duration changes to selected matching captions. Styling is retained. This preview is not approval or native verification."
        : "Basic text only; replacements preserve selected title timing and style. The outline is headless-only and is not encoded in FCPXML; native appearance is unverified. This is not approval." };
  };
  registerValidatedTool(server, "headless.decision.preview-captions", {
    description: `Preview reviewed basic captions in a Framekit-owned headless timeline without executing edits. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: captionPreviewSchema,
  }, async ({ planDigest, replaceTitleIds, ...input }) => sessionResult(() => previewDecisionCaptions(planReferences.resolve(input, planDigest), planDigest, replaceTitleIds)));
  registerValidatedTool(server, "headless.decision.approved-preview-captions", {
    description: `Prepare a single-use headless caption preview bound to the reviewed decision plan. ${decisionPreviewHint}`,
    reuseDefinitions: true,
    inputSchema: captionPreviewSchema,
  }, async ({ planDigest, replaceTitleIds, ...request }) => sessionResult(async () => {
    const input = planReferences.resolve(request, planDigest);
    const reviewed = await previewDecisionCaptions(input, planDigest, replaceTitleIds);
    const approved = await requireHeadlessProjects().previewApprovedEdit(input.projectId, {
      schemaVersion: 1, expectedRevision: input.revision, operations: reviewed.preview.command.operations,
    }, input.timelineId);
    if (!samePreviewBase(approved.before.timeline, reviewed.preview.before.timeline)
      || timelineIrDigest(approved.after.timeline) !== timelineIrDigest(reviewed.preview.after.timeline)) throw new Error("STALE_DECISION_PLAN: approved preview differs from the reviewed proposal");
    await previewDecisionCaptions(input, planDigest, replaceTitleIds);
    const now = Date.now();
    // Only a successful new approval preview replaces the previous manual
    // speech review. Failed previews and other occurrences leave it intact.
    for (const [token, entry] of decisionCaptionApprovals) {
      const previous = entry.input;
      const superseded = previous.projectId === input.projectId && previous.timelineId === input.timelineId
        && previous.occurrenceId === input.occurrenceId && isDeepStrictEqual(previous.revision, input.revision)
        && !isDeepStrictEqual(previous.caption.insertions ?? [], input.caption.insertions ?? []);
      if (entry.expiresAt <= now || superseded) decisionCaptionApprovals.delete(token);
    }
    while (decisionCaptionApprovals.size >= 256) decisionCaptionApprovals.delete(decisionCaptionApprovals.keys().next().value!);
    const previewToken = `decision-captions-${randomUUID()}`;
    decisionCaptionApprovals.set(previewToken, { input: structuredClone(input), planDigest, editToken: approved.previewToken, expiresAt: now + 10 * 60 * 1000 });
    return { ...reviewed, previewToken };
  }));
  registerValidatedTool(server, "headless.decision.approved-execute-captions", {
    description: "Execute one separately approved, decision-bound headless caption preview; native Final Cut is not used.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), previewToken: z.string().min(1), approved: z.literal(true) },
  }, async ({ projectId, sequenceId, previewToken }) => sessionResult(async () => {
    const entry = decisionCaptionApprovals.get(previewToken);
    if (!entry || entry.expiresAt <= Date.now() || entry.input.projectId !== projectId || entry.input.timelineId !== sequenceId) {
      throw new Error("DECISION_PREVIEW_INVALID: token is unknown, expired or belongs to another target");
    }
    decisionCaptionApprovals.delete(previewToken);
    const plans = options.headlessDecisionPlans;
    if (!plans) throw new Error("DECISION_PLAN_UNAVAILABLE: headless planning is not configured");
    try {
    const result = await plans.executeAcceptedPlan(entry.input, entry.planDigest, (lockedProject) =>
      requireHeadlessProjects().executeApprovedEdit(projectId, sequenceId, entry.editToken, lockedProject), async (edit) => {
      const observed = await requireHeadlessProjects().open(projectId);
      const revision = observed.timeline.revision; const expected = edit.after.timeline.revision;
      if (observed.timeline.project.id !== projectId || observed.timeline.sequence.id !== sequenceId
        || revision.id !== expected.id || revision.sequence !== expected.sequence || revision.timestamp !== expected.timestamp
        || timelineIrDigest(observed.timeline) !== timelineIrDigest(edit.after.timeline)) {
        throw new Error("HEADLESS_DECISION_READBACK_MISMATCH: committed project differs from independent readback");
      }
    });
    if (result.status === "applied") await trackApprovedEdit(projectId, sequenceId, result.edit, "approved-decision", entry.planDigest);
    else sessionEvidence.invalidate(projectId, sequenceId);
    return result;
    } catch (error) {
      if (error instanceof HeadlessEditUncertainError) sessionEvidence.invalidate(projectId, sequenceId);
      throw error;
    }
  }));

  registerValidatedTool(server, "headless.analysis.pin", {
    description: "Pin registered source evidence for headless.decision.plan at the current revision. First run speech.analyze, audio.analyze or media.understand with projectId. Pinning does not authorize edits.",
    inputSchema: { projectId: z.string().min(1), sequenceId: z.string().min(1), expectedRevision: revisionValueSchema,
      mediaId: z.string().min(1), kind: z.enum(["speech", "vad", "audio"]), range: rangeSchema },
  }, async ({ projectId, sequenceId, expectedRevision, mediaId, kind, range }) => sessionResult(async () => {
    if (!options.analysisEvidence) throw new Error("ANALYSIS_UNAVAILABLE: evidence storage is not configured");
    const projects = requireHeadlessProjects();
    const before = await projects.open(projectId);
    const unchanged = (after: typeof before) => before.timeline.revision.id === after.timeline.revision.id
      && before.timeline.revision.sequence === after.timeline.revision.sequence
      && before.timeline.revision.timestamp === after.timeline.revision.timestamp
      && timelineIrDigest(before.timeline) === timelineIrDigest(after.timeline);
    if (before.timeline.project.id !== projectId || before.timeline.sequence.id !== sequenceId
      || JSON.stringify(before.timeline.revision) !== JSON.stringify(expectedRevision)) throw new Error("STALE_CONTEXT: project target or revision changed");
    const resources = before.timeline.resources.filter((resource) => resource.id === mediaId && resource.sourceKind === "local-file" && resource.sourceDigest);
    const sources = projectSnapshotFromTimelineIr(before.timeline).media.filter((source) => source.mediaId === mediaId);
    if (resources.length !== 1 || sources.length !== 1) throw new Error("ANALYSIS_UNAVAILABLE: a unique registered source is required");
    const source = sources[0]!;
    const record = await options.analysisEvidence.index.load(source);
    const matches = record?.analysis.filter((item) => item.capability === (kind === "vad" ? "speech" : kind) && item.status === "analyzed") ?? [];
    const provider = matches.length === 1 ? matches[0]?.provenance?.analyzer : undefined;
    if (!provider) throw new Error("ANALYSIS_UNAVAILABLE: unique analysis provenance is required");
    const configured = await options.analysisEvidence.currentProvider(kind);
    if (!configured || !sameAnalyzerDescriptor(provider, configured)) {
      throw new Error("ANALYSIS_STALE_PROVIDER: configured analyzer differs from stored provenance");
    }
    const context = { kind, source, provider, revision: expectedRevision, range };
    const ref = await pinAnalysisEvidence(options.analysisEvidence.index, options.analysisEvidence.artifacts, context, verifyLocalMediaSource);
    const after = await projects.open(projectId);
    if (!unchanged(after)) throw new Error("STALE_CONTEXT: project changed during evidence pinning");
    const currentProvider = await options.analysisEvidence.currentProvider(kind);
    if (!currentProvider || !sameAnalyzerDescriptor(ref.provider, currentProvider)) {
      throw new Error("ANALYSIS_STALE_PROVIDER: configured analyzer changed during evidence pinning");
    }
    const currentRecord = await options.analysisEvidence.index.load(source);
    if (!currentRecord || `sha256:${createHash("sha256").update(JSON.stringify(currentRecord)).digest("hex")}` !== ref.artifactDigest) {
      throw new Error("ANALYSIS_STALE: analysis changed during evidence pinning");
    }
    const finalProject = await projects.open(projectId);
    if (!unchanged(finalProject)) throw new Error("STALE_CONTEXT: project changed during evidence pinning");
    const finalProvider = await options.analysisEvidence.currentProvider(kind);
    if (!finalProvider || !sameAnalyzerDescriptor(ref.provider, finalProvider)) {
      throw new Error("ANALYSIS_STALE_PROVIDER: configured analyzer changed during evidence pinning");
    }
    const finalCheckedProject = await projects.open(projectId);
    if (!unchanged(finalCheckedProject)) throw new Error("STALE_CONTEXT: project changed during evidence pinning");
    return { ref, notice: "Pinned source evidence is not edit approval or native occurrence proof." };
  }));

  registerValidatedTool(server, "media.understand", {
    description: "Return combined speech, audio, and visual understanding for one media item in the selected editor project or a named headless project.",
    inputSchema: { mediaId: z.string().min(1), projectId: z.string().min(1).optional() },
  }, async ({ mediaId, projectId }, extra) => {
    if (!projectId) return jsonResult(await runtime.understandMedia(mediaId));
    return sessionResult(async () => {
      const projects = requireHeadlessProjects();
      const project = await projects.open(projectId);
      const resource = project.timeline.resources.find(item => item.id === mediaId);
      if (resource?.sourceKind !== "local-file" || !resource.sourceDigest) {
        throw new Error("MEDIA_NOT_REGISTERED: analysis requires registered local media");
      }
      const result = await runtime.understandMediaInProject(mediaId, projectSnapshotFromTimelineIr(project.timeline), async () => {
        const current = await projects.open(projectId);
        if (JSON.stringify(current.timeline.revision) !== JSON.stringify(project.timeline.revision)) throw new Error("STALE_CONTEXT: project changed during media analysis");
      });
      if (!frames || resource.mediaKind !== "video" || resource.metadata?.stillImage
        || !resource.metadata?.streams.some(stream => stream.kind === "video")
        || !result.analysis.some(item => item.capability === "visual" && item.outcome === "unconfigured")) return result;
      const signalDiscovery = await frames.discovery({ projectId, mediaId, expectedRevision: project.timeline.revision }, extra.mcpReq.signal);
      return { ...result, signalDiscovery };
    });
  });

  registerValidatedTool(server, "rough-cut.plan", {
    description: "Choose indexed search, projectId with visualReview for semantic labels, or projectId with frameReview for source images. Use compactReview once across sources or indexOnly=true with additionalMediaIds. For known times skip the index. Batch up to 12 distinct positions. For grouped candidates include scopeMediaIds and copy mediaId, indexId and candidateId per position. Inspect images. " + submissionGuide + " Stop paging when nextCursor is absent or repeats. Signal analysis does not establish semantic labels. Replan and preview reviewProposal before approval.",
    modeKeys: ["frameReview", "visualReview", "sourceMotion"],
    inputSchema: roughCutPlanSchema.meta({ examples: [
      ...frameReviewExamples,
      { projectId: "coffee", visualReview: { mediaIds: ["camera-1"], actions: ["pour"], targetSeconds: 5, maxShots: 1, excludedLabels: ["reset"] } },
    ] }),
  }, async (request, extra) => {
    if ("sourceMotion" in request) {
      const { projectId, sourceMotion } = request;
      try {
        return await reviewMotion(requireHeadlessProjects(), options.frameReview, options.decodeMotion, { projectId, ...sourceMotion }, extra.mcpReq.signal, frames);
      } catch (error) {
        extra.mcpReq.signal.throwIfAborted();
        return sessionResult(async () => { throw error; });
      }
    }
    if ("frameReview" in request) {
      const { projectId, frameReview } = request;
      try {
        if (!frames) throw new Error("VISUAL_UNAVAILABLE: configure the headless frame review provider");
        const { metadata, images } = await frames.review(projectId, frameReview, extra.mcpReq.signal);
        if ("reviewProposal" in metadata && metadata.reviewProposal) {
          const guided = [...reviews, ...pendingOutputs].find(([, item]) => item.choice && item.request.projectId === projectId
            && isDeepStrictEqual(item.request.plan.revision, frameReview.expectedRevision));
          if (guided) Object.assign(metadata, { next: { tool: "headless.rough-cut.preview",
            arguments: { reviewProposal: metadata.reviewProposal, guidedPlanDigest: guided[0] } } });
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(metadata) }, ...images] };
      } catch (error) {
        extra.mcpReq.signal.throwIfAborted();
        return sessionResult(async () => { throw error; });
      }
    }
    if ("visualReview" in request) return sessionResult(async () => {
      const { projectId, visualReview } = request;
      const projects = requireHeadlessProjects();
      const { timeline } = await projects.open(projectId);
      const snapshot = projectSnapshotFromTimelineIr(timeline);
      const inputs = [];
      for (const mediaId of new Set(visualReview.mediaIds)) {
        const resource = timeline.resources.find(item => item.id === mediaId);
        const source = snapshot.media.find(item => item.mediaId === mediaId);
        if (!source || resource?.sourceKind !== "local-file" || resource.mediaKind !== "video" || !resource.metadata || !resource.sourceDigest) {
          throw new Error("MEDIA_NOT_REGISTERED: visual review requires registered local video");
        }
        await verifyLocalMediaSource(source);
        const understanding = await runtime.understandMediaInProject(mediaId, snapshot, () => verifyLocalMediaSource(source));
        inputs.push({ understanding, metadata: resource.metadata });
      }
      for (const input of inputs) await verifyLocalMediaSource(input.understanding.sourceIdentity);
      const current = await projects.open(projectId);
      if (JSON.stringify(current.timeline.revision) !== JSON.stringify(timeline.revision)) throw new Error("STALE_CONTEXT: project changed during visual review");
      const policy = policyFrom(visualReview);
      const result = planVisualReview(inputs, timeline.revision, visualReview.actions, visualReview.selections, policy);
      const localReviews = frames ? inputs.flatMap(({ understanding, metadata }) => {
        if (metadata.stillImage || !metadata.streams.some(stream => stream.kind === "video")) return [];
        if (!understanding.analysis.some(item => item.capability === "visual" && item.outcome === "unconfigured")) return [];
        const { mediaId } = understanding;
        return [{ mediaId, ...reviewRequest({ projectId, mediaId, expectedRevision: timeline.revision }, visualReview.actions,
          Object.values(policy).some(value => value !== undefined) ? policy : undefined, visualReview.mediaIds) }];
      }) : [];
      return localReviews.length ? { ...result, ...groupedReview(localReviews), localReviews } : result;
    });
    const { projectId, ...planRequest } = request;
    if (!projectId) return jsonResult(await runtime.planRoughCut(planRequest));
    return sessionResult(async () => {
      const project = await requireHeadlessProjects().open(projectId);
      const snapshot = projectSnapshotFromTimelineIr(project.timeline);
      const plan = await runtime.planRoughCutInProject(planRequest, snapshot);
      const video = snapshot.media.find(item => item.mediaKind === "video" && item.sourceDigest);
      const localReview = "Use media.understand for local signals, then rough-cut.plan frameReview with indexOnly=true, the registered mediaId, expectedRevision and actions. Inspect positions. " + submissionGuide;
      if (!plan.shots.length && frames && video && plan.diagnostics?.cause === "no_ranges") {
        const actions = frameReviewSchema.shape.actions.safeParse([...new Set(planRequest.query?.split(/\s+/u).filter(Boolean))]);
        if (actions.success) return { ...plan, nextAction: localReview, next: { tool: "rough-cut.plan", arguments: { projectId,
          frameReview: { mediaId: video.mediaId, expectedRevision: snapshot.revision, actions: actions.data } },
          instruction: "Try local frame review before configuring an external provider." } };
      }
      if (frames && !plan.shots.length && plan.diagnostics?.readiness.visual === "unconfigured"
        && project.timeline.resources.some(item => item.mediaKind === "video" && item.sourceKind === "local-file")) {
        return { ...plan, nextAction: localReview };
      }
      return plan;
    });
  });

  registerValidatedTool(server, "editor.assets", {
    description: "Search installed transitions, effects, titles, generators, and templates; filesystem discovery is the default and native Browser discovery is explicit.",
    inputSchema: {
      query: z.string().optional(),
      kind: z.enum(["transition", "effect", "title", "generator", "audio-effect", "template"]).optional(),
      vendor: z.string().optional(),
      discovery: z.enum(["background", "native", "all"]).optional().default("background"),
    },
  }, async (query) => jsonResult(await runtime.listAssets(query)));

  registerValidatedTool(server, "timeline.changes", {
    description: "Return ordered canonical timeline changes for one selected project and sequence.",
    inputSchema: {
      projectId: z.string().min(1).optional(),
      sequenceId: z.string().min(1).optional(),
      revision: revisionValueSchema.optional(),
      /** Legacy cursor retained for existing MCP clients. */
      sequence: z.number().int().nonnegative().optional(),
    },
  }, async ({ projectId, sequenceId, revision, sequence }) => {
    if (!(projectId && sequenceId && revision)) {
      const inspected = await inspectMcpEditor(runtime, options);
      const capability = inspected.capabilities.families.canonicalDocument.read;
      if (!capability.available) return capabilityErrorResult("timeline.changes", "canonicalDocument.read", capability);
      if (capability.evidenceTier === "headed-native") {
        return capabilityErrorResult("timeline.changes", "canonicalDocument.read", {
          available: false, backend: capability.backend, guarantee: "none",
          unavailableReason: "canonical timeline changes require an explicitly authorized headed read",
        });
      }
    }
    const project = projectId && sequenceId && revision
      ? undefined
      : await runtime.inspectProject();
    const from = revision ?? {
      id: `rev-${sequence ?? project!.revision.sequence}`,
      sequence: sequence ?? project!.revision.sequence,
      timestamp: new Date(sequence ?? project!.revision.sequence).toISOString(),
    };
    const result = await runtime.timelineChangesSince({
      target: {
        projectId: projectId ?? project!.projectId,
        sequenceId: sequenceId ?? project!.timeline.id,
      },
      from,
    });
    return jsonResult(result.status === "ready" && result.timeline
      ? { ...result.timeline, ...result }
      : result);
  });

  registerValidatedTool(server, "timeline.edit", {
    description: "Apply one supported edit after editing.route confirms the required capabilities; return read-after-write plus its diff.",
    inputSchema: editToolInputSchema,
  }, async (input) => {
    const { path, verification, ...operation } = input;
    const parsedOperation = editOperationSchema.parse(operation);
    await requireEditingRoute(runtime, options, "timeline.edit", path, parsedOperation.type);
    return jsonResult(await runtime.edit(parsedOperation, verification ?? {}));
  });

  registerValidatedTool(server, "rough-cut.construction.plan", {
    description: "Build a deterministic ordered rough-cut construction plan without changing the active project.",
    inputSchema: roughCutConstructionPlanInputSchema,
  }, async (request) => jsonResult(await runtime.planRoughCutConstruction(request)));

  registerValidatedTool(server, "rough-cut.construction.preview", {
    description: "Preview a deterministic rough cut with capability and revision checks before execution.",
    inputSchema: roughCutConstructionPlanInputSchema,
  }, async (request) => jsonResult(await runtime.previewRoughCutConstruction(request)));

  registerValidatedTool(server, "artifact.edit", {
    description: "Edit the identified managed FCPXML artifact in the background and return its artifact target, new revision, read-after-write, and diff.",
    inputSchema: artifactEditToolInputSchema,
  }, async (input) => {
    await requireEditingRoute(runtime, options, "artifact.edit");
    const { artifactPath, verification, ...operation } = input;
    const transaction = await runtime.editArtifact(artifactPath, editOperationSchema.parse(operation), verification ?? {});
    return jsonResult({ ...transaction, ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "editor.timeline.edit", {
    description: "Edit the active Final Cut project and sequence identified by IDs and base revision; return the live timeline target, read-after-write, and diff.",
    inputSchema: editorTimelineEditToolInputSchema,
  }, async (input) => {
    const { path, projectId, sequenceId, verification, ...operation } = input;
    const parsedOperation = editOperationSchema.parse(operation);
    await requireEditingRoute(runtime, options, "timeline.edit", path, parsedOperation.type);
    return jsonResult(await runtime.editTimeline(
      { projectId, sequenceId },
      parsedOperation,
      verification ?? {},
    ));
  });

  registerValidatedTool(server, "music.add", {
    description: "Preview adding a searched or imported music bed with placement, gain, and fades; execute the returned token with music.add.execute.",
    inputSchema: musicAddInputSchema,
  }, async (request) => jsonResult(await runtime.previewMusic(request)));

  registerValidatedTool(server, "music.add.preview", {
    description: "Preview adding a searched or imported music bed without mutating the timeline.",
    inputSchema: musicAddInputSchema,
  }, async (request) => jsonResult(await runtime.previewMusic(request)));

  registerValidatedTool(server, "music.add.execute", {
    description: "Execute a previously previewed music add and return verified placement and audio state.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }) => jsonResult(await runtime.executeEdit(previewToken)));

  registerValidatedTool(server, "timeline.edit.preview", {
    description: "Validate and preview one ordered, atomic Basic Editing MVP workflow after editing.route confirms capabilities; do not mutate the project.",
    inputSchema: {
      baseRevision: revisionValueSchema,
      operations: workflowOperationsSchema,
      verification: verificationPolicySchema.optional(),
      path: editingPathSchema,
    },
  }, async (request) => {
    const { path, ...editRequest } = request;
    await requireEditingRoute(runtime, options, "timeline.edit", path);
    return jsonResult(await runtime.previewEdit(editRequest));
  });

  registerValidatedTool(server, "timeline.mask.add.preview", {
    description: "Preview a bounded or supplied-alpha mask against an explicit project, sequence, revision, and occurrence without mutation.",
    inputSchema: timelineMaskInputSchema,
  }, async ({ projectId, sequenceId, baseRevision, occurrenceId, mask, verification }) => {
    await requireEditingRoute(runtime, options, "timeline.mask.add");
    return jsonResult(await runtime.previewTimelineEdit(
      { projectId, sequenceId },
      {
        baseRevision,
        operations: [{ type: "timeline.mask.add", occurrenceId, mask }],
        ...(verification ? { verification } : {}),
      },
    ));
  });

  registerValidatedTool(server, "artifact.edit.preview", {
    description: "Validate and preview an ordered background FCPXML artifact edit without mutating it or the open Final Cut timeline.",
    inputSchema: {
      artifactPath: z.string().trim().min(1),
      baseRevision: revisionValueSchema,
      operations: workflowOperationsSchema,
      verification: verificationPolicySchema.optional(),
    },
  }, async ({ artifactPath, baseRevision, operations, verification }) => {
    await requireEditingRoute(runtime, options, "artifact.edit");
    return jsonResult(await runtime.previewArtifactEdit(
      artifactPath,
      { baseRevision, operations, ...(verification ? { verification } : {}) },
    ).then(withArtifactPreviewProvenance));
  });

  registerValidatedTool(server, "editor.timeline.edit.preview", {
    description: "Preview ordered edits or a delivered primary storyline trim on the identified active revision. For a named trim use headed operations {request: 'shorten the Pour shot by two seconds', protectedRanges: []}. Include all protected ranges. Review ripple timing and obtain approval before execute.",
    inputSchema: {
      projectId: z.string().trim().min(1),
      sequenceId: z.string().trim().min(1),
      baseRevision: revisionValueSchema,
      operations: z.union([workflowOperationsSchema, z.strictObject({
        request: z.string().trim().min(1).max(400),
        protectedRanges: z.array(z.strictObject({ start: rationalTimeSchema, end: rationalTimeSchema })),
      })]),
      verification: verificationPolicySchema.optional(),
      path: editingPathSchema,
    },
  }, async ({ projectId, sequenceId, baseRevision, operations, verification, path }) => {
    await requireEditingRoute(runtime, options, "timeline.edit", path);
    if (!Array.isArray(operations)) {
      if (path !== "headed") throw new Error("CAPABILITY_UNAVAILABLE: named trims require path headed");
      return jsonResult(await runtime.previewNamedTrim({ projectId, sequenceId }, { baseRevision, verification, ...operations }));
    }
    return jsonResult(await runtime.previewTimelineEdit(
      { projectId, sequenceId },
      { baseRevision, operations, ...(verification ? { verification } : {}) },
    ));
  });

  registerValidatedTool(server, "artifact.edit.execute", {
    description: "Execute one short-lived background artifact edit preview token exactly once and verify the FCPXML artifact transaction.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }) => {
    await requireEditingRoute(runtime, options, "artifact.edit");
    const transaction = await runtime.executeEdit(previewToken);
    return jsonResult({ ...transaction, ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "artifact.edit.diff", {
    description: "Read the deterministic diff for a background FCPXML artifact transaction.",
    inputSchema: artifactTransactionInputSchema,
  }, async ({ artifactPath, transactionId }) => {
    const transaction = requireArtifactTransaction(runtime, transactionId, artifactPath);
    return jsonResult({ ...runtime.getDiff(transactionId), ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "artifact.edit.verify", {
    description: "Read verification checks for a background FCPXML artifact transaction.",
    inputSchema: artifactTransactionInputSchema,
  }, async ({ artifactPath, transactionId }) => {
    const transaction = requireArtifactTransaction(runtime, transactionId, artifactPath);
    return jsonResult({ ...(await runtime.verifyTransaction(transactionId)), ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "artifact.edit.undo", {
    description: "Restore a background FCPXML artifact transaction without changing the open Final Cut timeline.",
    inputSchema: artifactTransactionInputSchema,
  }, async ({ artifactPath, transactionId }) => {
    const transaction = requireArtifactTransaction(runtime, transactionId, artifactPath);
    const restored = await runtime.undo(transactionId);
    const artifact = await runtime.inspectArtifact();
    return jsonResult({
      ...restored,
      ...withTransactionProvenance(transaction, restored.revision, artifact.digest),
    });
  });

  registerValidatedTool(server, "editor.timeline.edit.execute", {
    description: "Execute one short-lived live timeline edit preview token exactly once and verify the timeline transaction.",
    inputSchema: { previewToken: z.string().min(1), path: editingPathSchema },
  }, async ({ previewToken, path }) => {
    await requireEditingRoute(runtime, options, "timeline.edit", path);
    return jsonResult(await runtime.executeEdit(previewToken));
  });

  registerValidatedTool(server, "timeline.edit.execute", {
    description: "Execute one short-lived composite edit preview token exactly once after editing.route capability checks, then verify the transaction.",
    inputSchema: { previewToken: z.string().min(1), path: editingPathSchema },
  }, async ({ previewToken, path }) => {
    await requireEditingRoute(runtime, options, "timeline.edit", path);
    return jsonResult(await runtime.executeEdit(previewToken));
  });

  registerValidatedTool(server, "timeline.mask.add.execute", {
    description: "Execute one short-lived mask preview token after capability and revision checks, then verify the mask state.",
    inputSchema: { previewToken: z.string().trim().min(1) },
  }, async ({ previewToken }) => {
    await requireEditingRoute(runtime, options, "timeline.mask.add");
    return jsonResult(await runtime.executeEdit(previewToken));
  });

  registerValidatedTool(server, "speech.analyze", {
    description: "Analyze speech, fillers and optional VAD with a configured provider. For headless sources pass projectId and a registered mediaId. Check availability before headless.analysis.pin. Without projectId this targets the editor.",
    inputSchema: { mediaId: z.string().min(1), range: rangeSchema.optional(), projectId: z.string().min(1).optional().describe("Supply the headless project that owns this media ID. Omit only for the selected editor.") },
  }, async ({ mediaId, range, projectId }) => {
    if (!projectId) return jsonResult(await runtime.analyzeSpeech(mediaId, range));
    return sessionResult(async () => {
      const projects = requireHeadlessProjects();
      const project = await projects.open(projectId);
      if (!project.timeline.resources.some((resource) => resource.id === mediaId && resource.sourceKind === "local-file" && resource.sourceDigest)) {
        throw new Error("MEDIA_NOT_REGISTERED: analysis requires registered local media");
      }
      const result = await runtime.analyzeSpeechInProject(mediaId, projectSnapshotFromTimelineIr(project.timeline), range);
      const current = await projects.open(projectId);
      if (JSON.stringify(current.timeline.revision) !== JSON.stringify(project.timeline.revision)) throw new Error("STALE_CONTEXT: project changed during speech analysis");
      return result;
    });
  });

  registerValidatedTool(server, "speech.filler.remove.preview", {
    description: "Analyze a selected canonical timeline range and preview removal of high-confidence filler words with safe rational delete ranges.",
    inputSchema: fillerRemovalInputSchema,
  }, async (request) => jsonResult(await runtime.previewFillerRemoval(request)));

  registerValidatedTool(server, "speech.filler.remove.execute", {
    description: "Execute a previously previewed filler removal, re-analyze adjacent speech, and return the verified or rolled-back transaction.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }) => jsonResult(await runtime.executeFillerRemoval(previewToken)));

  registerValidatedTool(server, "audio.analyze", {
    description: "Analyze loudness, true peak, and silence for one media item or source range in the editor or a named headless project.",
    inputSchema: { mediaId: z.string().min(1), range: rangeSchema.optional(), projectId: z.string().min(1).optional() },
  }, async ({ mediaId, range, projectId }) => {
    if (!projectId) return jsonResult(await runtime.analyzeAudio(mediaId, range));
    return sessionResult(async () => {
      const projects = requireHeadlessProjects();
      const project = await projects.open(projectId);
      if (!project.timeline.resources.some((resource) => resource.id === mediaId && resource.sourceKind === "local-file" && resource.sourceDigest)) {
        throw new Error("MEDIA_NOT_REGISTERED: analysis requires registered local media");
      }
      const result = await runtime.analyzeAudioInProject(mediaId, projectSnapshotFromTimelineIr(project.timeline), range);
      const current = await projects.open(projectId);
      if (JSON.stringify(current.timeline.revision) !== JSON.stringify(project.timeline.revision)) throw new Error("STALE_CONTEXT: project changed during audio analysis");
      return result;
    });
  });

  registerValidatedTool(server, "audio.noise.analyze", {
    description: "Analyze unwanted background noise for one media item when a noise analyzer is configured.",
    inputSchema: { mediaId: z.string().min(1), range: rangeSchema.optional() },
  }, async ({ mediaId, range }) => jsonResult(await runtime.analyzeNoise(mediaId, range)));

  registerValidatedTool(server, "audio.noise.reduce.preview", {
    description: "Preview a bounded noise-reduction adjustment and its affected ranges without mutating the editor.",
    inputSchema: noiseReductionInputSchema,
  }, async (request) => {
    const { baseRevision, ...input } = request;
    return skillPreviewResult(await runtime.previewSkill({
      skillId: "audio-noise-reduction",
      baseRevision,
      input,
    }));
  });

  registerValidatedTool(server, "audio.noise.reduce.execute", {
    description: "Execute one previewed noise-reduction adjustment and return post-write measurement verification and rollback state.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }) => jsonResult(await runtime.executeSkill(previewToken)));

  registerValidatedTool(server, "color.correction.preview", {
    description: "Preview a clip-scoped basic color correction with before/after values without mutating the editor.",
    inputSchema: colorCorrectionInputSchema,
  }, async (request) => {
    const { baseRevision, ...input } = request;
    return skillPreviewResult(await runtime.previewSkill({
      skillId: "color-correction",
      baseRevision,
      input,
    }));
  });

  registerValidatedTool(server, "color.correction.execute", {
    description: "Execute one previewed basic color correction and return the target verification, diff, and rollback state.",
    inputSchema: { previewToken: z.string().min(1) },
  }, async ({ previewToken }) => jsonResult(await runtime.executeSkill(previewToken)));

  registerValidatedTool(server, "edit.diff", {
    description: "Read the deterministic diff for a completed edit transaction.",
    inputSchema: { transactionId: z.string().min(1) },
  }, async ({ transactionId }) => {
    const transaction = runtime.getTransaction(transactionId);
    return jsonResult({ ...runtime.getDiff(transactionId), ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "edit.verify", {
    description: "Read verification checks for a completed transaction.",
    inputSchema: { transactionId: z.string().min(1) },
  }, async ({ transactionId }) => {
    const transaction = runtime.getTransaction(transactionId);
    return jsonResult({ ...(await runtime.verifyTransaction(transactionId)), ...withTransactionProvenance(transaction) });
  });

  registerValidatedTool(server, "edit.undo", {
    description: "Restore the pre-edit snapshot for a completed transaction.",
    inputSchema: { transactionId: z.string().min(1) },
  }, async ({ transactionId }) => {
    const transaction = runtime.getTransaction(transactionId);
    const restored = await runtime.undo(transactionId);
    const artifact = transaction.target?.kind === "artifact" ? await runtime.inspectArtifact() : undefined;
    return jsonResult({
      ...restored,
      ...withTransactionProvenance(transaction, restored.revision, artifact?.digest),
    });
  });

  return server;
}

function withTransactionProvenance(
  transaction: EditTransaction,
  revision: ContextRevision = transaction.after.revision,
  digest = transaction.artifactDigest,
) {
  const target = transaction.target;
  const artifact = target?.kind === "artifact"
    ? {
        mode: "background-artifact" as const,
        path: target.artifactPath,
        revisionScope: "artifact" as const,
        revision: structuredClone(revision),
        ...(digest ? { digest } : {}),
        mutatesOpenTimeline: false as const,
      }
    : undefined;
  return {
    ...(target ? { target: structuredClone(target) } : {}),
    ...(artifact ? { artifact } : {}),
    provenance: {
      surface: target?.kind === "artifact" ? "artifact" as const : "live-timeline" as const,
      revisionScope: target?.kind === "artifact" ? "artifact" as const : "live-timeline" as const,
      revision: structuredClone(revision),
      ...(target?.kind === "artifact" && digest ? { digest } : {}),
      mutatesOpenTimeline: target?.kind !== "artifact",
    },
  };
}

function withArtifactPreviewProvenance(preview: CompositeEditPreview) {
  const target = preview.target as EditTarget;
  if (target.kind !== "artifact") {
    throw new Error("INVALID_ARTIFACT_TARGET: preview is not bound to an artifact");
  }
  const artifact = {
    mode: "background-artifact" as const,
    path: target.artifactPath,
    revisionScope: "artifact" as const,
    revision: structuredClone(preview.baseRevision),
    ...(preview.artifactDigest ? { digest: preview.artifactDigest } : {}),
    mutatesOpenTimeline: false as const,
  };
  return {
    ...preview,
    artifact,
    provenance: {
      surface: "artifact" as const,
      revisionScope: "artifact" as const,
      revision: structuredClone(preview.baseRevision),
      ...(preview.artifactDigest ? { digest: preview.artifactDigest } : {}),
      mutatesOpenTimeline: false as const,
    },
  };
}

async function resolveNativeTitleAsset(runtime: AgentVideoRuntime, assetId: string) {
  const assets = await runtime.listAssets();
  const asset = assets.find((candidate) => candidate.id === assetId);
  if (!asset) throw new Error(`TITLE_ASSET_NOT_FOUND: installed title asset ${assetId} was not discovered`);
  if (asset.kind !== "title") throw new Error(`TITLE_ASSET_INCOMPATIBLE: ${assetId} is not an installed Final Cut title asset`);
  return asset;
}

async function resolveNativeTransitionAsset(
  runtime: AgentVideoRuntime,
  nativeEditor: NativeFinalCutEditor,
  assetId: string,
  nativeTransitionAssets: Map<string, NativeFinalCutTransitionMatch> = new Map(),
  signal?: AbortSignal,
) {
  const cachedAsset = nativeTransitionAssets.get(assetId);
  if (cachedAsset) return cachedAsset;
  let assets: Awaited<ReturnType<AgentVideoRuntime["listAssets"]>> = [];
  try {
    assets = await runtime.listAssets({ kind: "transition" });
  } catch {
    // A native-only session may not expose the runtime asset registry. Native
    // discovery below remains the source of truth in that case.
  }
  const asset = assets.find((candidate) => candidate.id === assetId);
  // The runtime registry identifies installed assets by filesystem metadata;
  // transition placement must use the stable identity returned by Final Cut's
  // Transitions browser. Resolve registry assets back through native discovery
  // instead of fabricating a native identity from the registry id.
  const nativeMatches = await nativeEditor.searchTransitions(asset?.name ?? assetId, { signal });
  const matchingNativeMatches = asset
    ? nativeMatches.filter((candidate) => candidate.name === asset.name)
    : nativeMatches.filter((candidate) => candidate.id === assetId || candidate.identity === assetId);
  if (asset && matchingNativeMatches.length > 1) {
    throw new Error(`TRANSITION_ASSET_AMBIGUOUS: native transition name ${asset.name} has multiple stable identities`);
  }
  const nativeMatch = matchingNativeMatches[0];
  if (!nativeMatch) throw new Error(`TRANSITION_ASSET_NOT_FOUND: installed transition asset ${assetId} was not discovered`);
  return nativeMatch;
}

async function connectionStatus(options: McpServerOptions): Promise<McpConnectionStatus> {
  return await options.connectionStatus?.() ?? {
    state: "ready",
    editorDetected: false,
    extensionInstalled: false,
    socketPath: null,
    capabilities: null,
  };
}

function requiresLivePublishAlignment(options: McpServerOptions): boolean {
  return options.processMode === "headed" && Boolean(options.connectionStatus && options.projectPublisher);
}

async function effectiveConnectionStatus(
  runtime: AgentVideoRuntime,
  options: McpServerOptions,
): Promise<McpConnectionStatus> {
  const status = await connectionStatus(options);
  const hasConnectionCapabilities = isRuntimeCapabilities(status.capabilities);
  if (status.state !== "ready" || (options.connectionStatus && !hasConnectionCapabilities)) {
    return normalizeConnectionStatus(status) as McpConnectionStatus;
  }

  try {
    const inspected = await inspectMcpEditor(runtime, options);
    return {
      ...status,
      // Editor connectivity remains useful even if publishing is blocked.
      ...(requiresLivePublishAlignment(options)
        ? { nativeHandoffReadiness: inspected.preflight.nativeHandoffReadiness } : {}),
      identity: inspected.identity,
      capabilities: inspected.capabilities,
      preflight: inspected.preflight,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return normalizeConnectionStatus({
      ...status,
      state: "unavailable",
      lastError: {
        code: message.match(/\bFRAMEKIT_[A-Z_]+\b/)?.[0] ?? "CAPABILITY_UNAVAILABLE",
        message: `effective runtime capability inspection failed: ${message}`,
      },
      identity: undefined,
      capabilities: undefined,
      preflight: undefined,
    }) as McpConnectionStatus;
  }
}

async function inspectCanonicalReadForMcp<T>(
  runtime: AgentVideoRuntime,
  options: McpServerOptions,
  operation: string,
  confirmHeadedRead: boolean | undefined,
  expectedTarget: { projectId: string; sequenceId: string } | undefined,
  read: () => Promise<T>,
  targetOf: (result: T) => { projectId?: string; sequenceId?: string },
) {
  const passive = await inspectMcpEditor(runtime, options);
  const headed = passive.identity.backend === "final-cut-native-canonical";
  if (headed && (!confirmHeadedRead || !expectedTarget)) {
    return mcpReadErrorResult(
      "HEADED_READ_CONFIRMATION_REQUIRED",
      `${operation} requires confirmHeadedRead and expectedTarget projectId and sequenceId before exporting a canonical snapshot`,
      operation,
    );
  }

  if (headed && expectedTarget) {
    const before = await runtime.inspectLiveEditor();
    if (!liveTargetMatches(before, expectedTarget)) {
      return mcpReadErrorResult("TARGET_MISMATCH", `${operation} active project or sequence differs from expectedTarget`, operation);
    }
  }

  return runtime.withCanonicalReadScope(async () => {
    const inspected = await inspectMcpEditor(runtime, options, true);
    const capability = inspected.capabilities.families.canonicalDocument.read;
    if (!capability.available) return capabilityErrorResult(operation, "canonicalDocument.read", capability);
    try {
      const result = await read();
      if (headed && expectedTarget) {
        const live = await runtime.inspectLiveEditor();
        const returnedTarget = targetOf(result);
        if (!liveTargetMatches(live, expectedTarget)
          || (returnedTarget.projectId !== undefined && returnedTarget.projectId !== expectedTarget.projectId)
          || (returnedTarget.sequenceId !== undefined && returnedTarget.sequenceId !== expectedTarget.sequenceId)) {
          return mcpReadErrorResult("TARGET_MISMATCH", `${operation} result or active target changed during the headed read`, operation);
        }
      }
      return jsonResult(result);
    } catch (error) {
      return capabilityUnavailableErrorResult(error);
    }
  });
}

function liveTargetMatches(
  live: Awaited<ReturnType<AgentVideoRuntime["inspectLiveEditor"]>>,
  target: { projectId: string; sequenceId: string },
): boolean {
  return live.project?.id === target.projectId && live.sequence?.id === target.sequenceId;
}

function mcpReadErrorResult(code: string, message: string, operation: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ code, message, operation }) }],
  };
}

async function inspectMcpEditor(runtime: AgentVideoRuntime, options: McpServerOptions, probeCanonicalSnapshot = false) {
  const inspected = await runtime.inspectEditor({ probeCanonicalSnapshot });
  const fingerprint = options.buildFingerprint ?? FRAMEKIT_BUILD_FINGERPRINT;
  const buildAlignment = assessBuildAlignment(
    fingerprint,
    inspected.identity.buildFingerprint,
    options.validationCommit,
  );
  if (options.requireBuildAlignment && buildAlignment.status !== "matched") {
    throw new Error(`FRAMEKIT_BUILD_ALIGNMENT_MISMATCH: ${buildAlignment.message}`);
  }
  const native = options.nativeEditor?.capabilities();
  const processMode = options.processMode ?? (native ? "headed" : "headless");
  const configuredPublisher = Boolean(options.projectPublisher && (
    typeof options.projectPublisher.isAvailable !== "function" || options.projectPublisher.isAvailable()
  ));
  const publisherExecutionMode = configuredPublisher
    ? (typeof options.projectPublisher?.executionMode === "function"
      ? options.projectPublisher.executionMode()
      : "headed-only")
    : "unavailable";
  const alignedForPublish = !requiresLivePublishAlignment(options) || buildAlignment.status === "matched";
  const publishingAvailable = configuredPublisher && alignedForPublish && (
    publisherExecutionMode === "background-capable"
    || processMode === "headed"
  );
  const publishingMode = publishingAvailable ? publisherExecutionMode : "unavailable";
  const exportAvailable = Boolean(options.videoExporter?.isAvailable());
  const backgroundExportAvailable = Boolean(options.backgroundRenderer?.isAvailable());
  const capabilities = withCapabilityFamilies({
    ...inspected.capabilities,
    editor: {
      ...inspected.capabilities.editor,
      artifactPublish: publishingAvailable,
      artifactPublishMode: publishingMode,
      ...(publishingAvailable ? { artifactPublishDispatchGuarantee: "requested-unverified" as const } : {}),
      ...(publishingAvailable ? {} : { timelinePublishNewProject: false }),
      videoExport: exportAvailable,
      backgroundRender: backgroundExportAvailable,
      externalRender: false,
    },
  }, {
    backend: inspected.identity.backend,
    nativeBackend: "final-cut-accessibility",
    native: {
      selectionWrite: Boolean(native?.selectionEdit),
      undo: Boolean(native?.undo),
      mediaLibrarySearch: Boolean(native?.mediaLibrarySearch),
      mediaImport: Boolean(native?.mediaImport),
      mediaSelection: Boolean(native?.mediaSelection),
      mediaAppendSelected: Boolean(native?.mediaAppendSelected),
      timelineOccurrenceLocate: Boolean(native?.timelineOccurrenceLocate),
      bladeAtPlayhead: Boolean(native?.bladeAtPlayhead),
      deleteRange: Boolean(native?.deleteRange),
      trimToDuration: Boolean(native?.trimToDuration),
      mediaAppend: Boolean(native?.mediaAppend),
      mediaInsert: Boolean(native?.mediaInsert),
      titlePlacement: Boolean(native?.titlePlacement),
      titleDiscovery: Boolean(native?.titleDiscovery),
      pictureInPicture: Boolean(native?.pictureInPicture),
      transitionDiscovery: Boolean(native?.transitionDiscovery),
      transitionPlacement: Boolean(native?.transitionPlacement),
      masking: Boolean(native?.masking),
      timelineFocus: Boolean(native?.timelineFocus),
      projectCreation: false,
      clipInsertion: false,
      clipMovement: false,
    },
    publishing: publishingAvailable,
    publishingBackend: publishingMode === "background-capable" ? "fcpxml-document-open" : "fcpxml-publisher",
    publishingGuarantee: "native-verified",
    export: exportAvailable,
    exportBackend: "final-cut-native-export",
    backgroundExport: {
      available: backgroundExportAvailable,
      backend: "external-renderer",
      guarantee: backgroundExportAvailable ? "verified" : "none",
      ...(backgroundExportAvailable ? { evidenceTier: "artifact-rendered" as const } : { unavailableReason: "background rendering is unavailable" }),
    },
    backgroundExportBackend: "external-renderer",
    externalExport: {
      available: false,
      backend: "external-renderer",
      guarantee: "none",
      unavailableReason: "external rendering is unavailable",
    },
    externalExportBackend: "external-renderer",
  });
  return {
    ...inspected,
    capabilities,
    workflows: {
      artifact: {
        mode: "background-artifact",
        tools: [...BACKGROUND_ARTIFACT_WORKFLOW],
        requiresFinalCutFrontmost: false,
        changesOpenTimeline: false,
      },
    },
    preflight: {
      ...createCapabilityPreflight(inspected.identity, capabilities, {
        processMode,
        nativeWrite: Boolean(native?.selectionEdit),
      }),
      fingerprint,
      buildAlignment,
      nativeHandoffReadiness: await createNativeHandoffReadiness(options.projectPublisher, buildAlignment),
    } satisfies McpCapabilityPreflight,
    ...(native ? { native } : {}),
  };
}

async function inspectNativeHandoffReadiness(
  runtime: AgentVideoRuntime,
  options: McpServerOptions,
  saved?: FinalCutProjectPublishJob,
): Promise<NativeHandoffReadiness> {
  const fingerprint = options.buildFingerprint ?? FRAMEKIT_BUILD_FINGERPRINT;
  let extensionFingerprint: FramekitBuildFingerprint | undefined;
  try {
    extensionFingerprint = (await runtime.inspectEditor({ probeCanonicalSnapshot: false })).identity.buildFingerprint;
  } catch {
    const status = await connectionStatus(options).catch(() => undefined);
    extensionFingerprint = status?.identity?.buildFingerprint;
  }
  const buildAlignment = assessBuildAlignment(
    fingerprint,
    extensionFingerprint,
    options.validationCommit,
  );
  return createNativeHandoffReadiness(options.projectPublisher, buildAlignment, saved?.jobId, false,
    saved && { saved, inspect: options.inspectPublishRecord });
}

async function createNativeHandoffReadiness(
  publisher: FinalCutProjectPublisher | undefined,
  buildAlignment: BuildAlignmentReport,
  publishJobId?: string,
  retained = false,
  receipt?: { saved: FinalCutProjectPublishJob; inspect: McpServerOptions["inspectPublishRecord"] },
): Promise<NativeHandoffReadiness> {
  const publisherReadiness = inspectProjectPublisherReadiness(publisher);
  const reasons = [...publisherReadiness.reasons];
  if (retained) {
    reasons.unshift({
      code: "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED",
      message: "Inspect editor.native.recovery.evidence.inspect before any live probe. Do not retry or release.",
    });
  }
  if ((publisherReadiness.available !== true || publisherReadiness.targetBindingAvailable !== true) && reasons.length === 0) {
    reasons.push({
      code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
      message: "Publisher or native target binding is unavailable",
    });
  }
  if (buildAlignment.status !== "matched") {
    reasons.push({
      code: buildAlignment.status === "mismatched"
        ? "FRAMEKIT_BUILD_ALIGNMENT_MISMATCH"
        : "FRAMEKIT_BUILD_ALIGNMENT_MISSING",
      message: `Workflow Extension build alignment is ${buildAlignment.status}: ${buildAlignment.message}. Load the matching extension, restart Final Cut Pro and recheck readiness before resuming the same job.`,
    });
  }

  let guidance = readinessGuidance(retained, publishJobId);
  let publish: NativeHandoffReadiness["publish"];
  let verifiedTarget: NativeHandoffReadiness["createdTarget"];
  if (publishJobId && !retained) {
    if (!publisher || typeof publisher.getPublishJob !== "function") {
      reasons.push({
        code: "FINAL_CUT_PUBLISH_JOB_UNAVAILABLE",
        message: `Publish job ${publishJobId} cannot be inspected because the publisher is unavailable`,
      });
    } else {
      try {
        // The publisher may cache a different receipt from the durable reader.
        // Check both sides of live readback against the original snapshot.
        const loadMatchingJob = async () => {
          const job = typeof publisher.loadPublishJob === "function"
            ? await publisher.loadPublishJob(publishJobId)
            : publisher.getPublishJob(publishJobId);
          if (job.jobId !== publishJobId || (receipt && (!sameStoredJob(job, receipt.saved)
            || (receipt.inspect && !sameStoredJob(await receipt.inspect(publishJobId), receipt.saved))))) {
            throw new Error("publisher returned a different job");
          }
          return job;
        };
        const job = await loadMatchingJob();
        // Historical verification cannot establish current target identity.
        guidance = job.state === "verified"
          ? deliveryGuidance({ jobId: publishJobId }, "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE")
          : deliveryGuidance(job);
        publish = { jobId: job.jobId, state: job.state };
        const resultTarget = structuredClone(job.result?.createdTarget);
        const targetMatches = job.createdTarget
          && resultTarget
          && nativeTargetIdentityMatches(job.createdTarget, resultTarget);
        if (job.state === "verified" && job.result?.verified === true && targetMatches) {
          if (reasons.length > 0) {
            reasons.push({
              code: "FINAL_CUT_PUBLISH_TARGET_REBIND_FAILED",
              message: "Publisher readiness and matching builds are required before target revalidation",
            });
          } else if (typeof publisher.verifyCreatedTarget === "function") {
            try {
              const reboundTarget = structuredClone(await publisher.verifyCreatedTarget(publishJobId));
              await loadMatchingJob();
              if (!nativeTargetIdentityMatches(resultTarget, reboundTarget)) {
                throw new Error("persisted target identity changed during live rebind");
              }
              verifiedTarget = reboundTarget;
            } catch (error) {
              reasons.push({
                code: "FINAL_CUT_PUBLISH_TARGET_REBIND_FAILED",
                message: `Publish job ${job.jobId} no longer matches the live native target: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          } else {
            reasons.push({
              code: "FINAL_CUT_PUBLISH_TARGET_REBIND_UNAVAILABLE",
              message: `Publish job ${job.jobId} cannot be rebound because the publisher cannot revalidate the native library and active target`,
            });
          }
        } else {
          reasons.push({
            code: "FINAL_CUT_PUBLISH_TARGET_UNVERIFIED",
            message: job.error?.message
              ? `Publish job ${job.jobId} is ${job.state}; native project and sequence IDs remain withheld: ${job.error.message}`
              : `Publish job ${job.jobId} is ${job.state}; native project and sequence IDs are reported only after native readback verifies them`,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reasons.push({
          code: "FINAL_CUT_PUBLISH_JOB_UNAVAILABLE",
          message: `Publish job ${publishJobId} could not be inspected: ${message}`,
        });
      }
    }
  }

  const ready = reasons.length === 0;
  return {
    status: ready ? (publishJobId ? "verified" : "ready") : "blocked",
    ...(!ready ? { deliveryGuidance: guidance } : {}),
    reasons,
    targetBinding: {
      available: publisherReadiness.targetBindingAvailable,
      guarantee: publisherReadiness.targetBindingAvailable ? "native-readback" : "none",
    },
    buildAlignment,
    ...(publish ? { publish } : {}),
    ...(ready && verifiedTarget ? { createdTarget: verifiedTarget } : {}),
  };
}

function nativeTargetIdentityMatches(
  left: {
    kind: "editor.project";
    projectId: string;
    sequenceId: string;
    libraryId?: string;
    libraryPath?: string;
    eventId?: string;
  },
  right: {
    kind: "editor.project";
    projectId: string;
    sequenceId: string;
    libraryId?: string;
    libraryPath?: string;
    eventId?: string;
  },
): boolean {
  return left.kind === "editor.project" && right.kind === "editor.project"
    && [left.projectId, left.sequenceId, left.libraryId, left.eventId].every(id => typeof id === "string" && id.trim().length > 0)
    && left.projectId === right.projectId
    && left.sequenceId === right.sequenceId
    && left.libraryId === right.libraryId
    && left.libraryPath === right.libraryPath
    && left.eventId === right.eventId;
}

function inspectProjectPublisherReadiness(
  publisher: FinalCutProjectPublisher | undefined,
): FinalCutProjectPublishReadiness {
  if (!publisher) {
    return {
      available: false,
      targetBindingAvailable: false,
      reasons: [{
        code: "FINAL_CUT_PUBLISH_PROVIDER_UNAVAILABLE",
        message: "No Final Cut project publisher is configured",
      }],
    };
  }
  if (typeof publisher.inspectReadiness === "function") return publisher.inspectReadiness();

  // Keep older injected publisher implementations fail-closed but inspectable.
  const available = typeof publisher.isAvailable === "function" && publisher.isAvailable();
  return {
    available,
    targetBindingAvailable: available,
    reasons: available ? [] : [{
      code: "FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE",
      message: "Native publisher readiness or target-binding provider is unavailable",
    }],
  };
}

export async function assertRequiredBuildAlignment(runtime: AgentVideoRuntime, options: McpServerOptions): Promise<void> {
  const inspected = await runtime.inspectEditor({ probeCanonicalSnapshot: false });
  const fingerprint = options.buildFingerprint ?? FRAMEKIT_BUILD_FINGERPRINT;
  const alignment = assessBuildAlignment(
    fingerprint,
    inspected.identity.buildFingerprint,
    options.validationCommit,
  );
  if (alignment.status !== "matched") {
    throw new Error(`FRAMEKIT_BUILD_ALIGNMENT_MISMATCH: ${alignment.message}`);
  }
}

// The persisted job describes publisher progress. Only the guard knows whether
// this server still owns the right to resume readback.
function retainedPublishGuidance(job: object, reservationId: string | undefined, canVerify: boolean) {
  const result = { ...job } as Partial<FinalCutProjectPublishJob>;
  // Older persisted errors can carry advice that predates the reservation.
  if (result.error && typeof result.error.message === "string") {
    const message = result.error.message.replace(/; (?:retry this job|bring Final Cut Pro to the front and retry this job|retain this job and resume verification).*$/i, "");
    result.error = { ...result.error, message };
  }
  if (result.state === "awaiting-user" && (!canVerify || !result.assistance
    || result.assistance.expiresAt <= Date.now() || !reservationId || result.reconciliation?.nativeReservationId !== reservationId)) {
    delete result.assistance;
    result.state = "verification-pending";
  }
  const unopened = result.handoff?.automaticOpening && observedHandoff(result).open !== "observed";
  const nextAction = result.state === "verified" ? "none"
    : result.state === "awaiting-user" ? "confirm-verification"
    : result.state === "verification-pending" && canVerify && !unopened ? "confirm-verification" : "inspect";
  return {
    ...result, nextAction, retryable: false,
    ...(reservationId ? { recoveryReservation: { status: "recovery-required", reservationId, reason: "native-quiescence-unproven" } } : {}),
  };
}

function withPublishRecoveryGuard<T extends FinalCutProjectPublisher>(
  provider: T,
  recovery: Pick<FileCanonicalRecoveryGuard, "assertClear" | "beginNative" | "inspectNativeReservation">,
  validateRoute: (provider: T, property: "executePublishJob" | "publishNewProject") => Promise<void>,
  preflight?: (jobId: string) => Promise<void>,
) {
  const allowed = new Set<PropertyKey>(["isAvailable", "inspectReadiness", "executionMode", "getPublishJob", "preparePublish"]);
  let current: { jobId?: string; reservation: Awaited<ReturnType<FileCanonicalRecoveryGuard["beginNative"]>>; active: boolean; dispatched: boolean; needsBinding: boolean; dispatchId?: string; requestedIntent?: { libraryPath: string; artifactDigest: string; state: string }; requestedConfiguration?: Array<PropertyDescriptor | undefined> } | undefined;
  const publisher = new Proxy(provider, {
    get(target, property) {
      if (property !== "executePublishJob" && property !== "publishNewProject") {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "loadPublishJob") {
          return async (jobId: string) => {
            // Canonical checkpoints share this path. Keep status readable when
            // inspection cannot establish a native reservation or a clear guard.
            const observed = await recovery.inspectNativeReservation().catch(() => null);
            // Verification can settle during inspection without releasing the reservation.
            const job = await Reflect.apply(value, target, [jobId]) as FinalCutProjectPublishJob;
            if (observed === null || (!observed && current)) return retainedPublishGuidance(job, undefined, false);
            if (!observed) return job;
            const canVerify = current?.reservation.reservationId === observed.reservationId
              && !current.active && current.jobId === jobId && job.jobId === jobId;
            return retainedPublishGuidance(job, observed.reservationId, canVerify);
          };
        }
        if (allowed.has(property)) return value.bind(target);
        return async (...args: unknown[]) => {
          await recovery.assertClear();
          return Reflect.apply(value, target, args);
        };
      }
      return async (...args: unknown[]) => {
        const jobId = property === "executePublishJob" && typeof args[0] === "string" ? args[0] : undefined;
        let provenDisabled = false;
        let entry = current;
        const acquiringReservation = !entry;
        if (entry) {
          if (entry.active || !jobId || entry.jobId !== jobId || args[1] !== true || args[2] !== true
          ) {
            throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish reservation only permits verification of its settled pending job");
          }
          entry.active = true;
          try {
            const observed = await recovery.inspectNativeReservation();
            if (observed?.reservationId !== entry.reservation.reservationId) {
              throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish reservation changed before verification");
            }
            const getJob = Reflect.get(target, "getPublishJob", target) as (id: string) => { jobId?: unknown; state?: string } | undefined;
            const job = getJob.call(target, jobId);
            if (job?.state !== "verification-pending" || (job.jobId !== undefined && job.jobId !== jobId)) {
              throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish job changed before verification");
            }
          } catch (error) {
            entry.active = false;
            throw error;
          }
        } else {
          // Never invoke caller-controlled job lookup before the reservation.
          const job = jobId ? inertBuiltInPublishJob(target, jobId) : undefined;
          if (job && job.jobId !== jobId) throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish job identity mismatch");
          if (jobId && preflight && (job?.state === "awaiting-confirmation" || job?.state === "awaiting-final-cut")) {
            await recovery.assertClear();
            try {
              await preflight(jobId);
              await validateRoute(target, "executePublishJob");
            } catch (error) {
              if (current || !isDeepStrictEqual(inertBuiltInPublishJob(target, jobId), job)) throw error;
              await recovery.assertClear();
              throw new PublishPreflightError(error instanceof Error ? error.message : String(error), { cause: error });
            }
            if (current || !isDeepStrictEqual(inertBuiltInPublishJob(target, jobId), job)) {
              throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish job changed during preflight");
            }
          }
          const pending = job?.state === "verification-pending" || job?.state === "awaiting-user";
          const operation = jobId
            ? `native.publish.${createHash("sha256").update(jobId).digest("hex")}`
            : "native.publish.direct";
          const path = job?.targetLibraryPath;
          const digest = job?.artifactDigest;
          const context = jobId && !pending && /^publish-job-[a-z0-9-]{1,80}$/.test(jobId)
            && typeof path === "string" && path.length <= 4096 && isAbsolute(path) && path.endsWith(".fcpbundle")
            && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)
            ? Object.freeze({ kind: "publish" as const, jobId, dispatchId: randomUUID(), requestedTarget: Object.freeze({ libraryPath: path }),
              artifactDigest: digest, executorIdentity: null, nativeQuiescence: "unproven" as const })
            : undefined;
          // Capture primitives and data descriptors before awaiting the guard;
          // its implementation must not rewrite the evidence used for rechecks.
          const configurationKeys = ["enabled", "liveState", "readCanonicalSnapshot", "sourcePath", "publishJobsDirectory"];
          const requestedConfiguration = job ? configurationKeys.map((key) => Object.getOwnPropertyDescriptor(target, key)) : undefined;
          const requestedIntent = context && job ? { libraryPath: context.requestedTarget.libraryPath,
            artifactDigest: context.artifactDigest, state: job.state } : undefined;
          const reservation = await recovery.beginNative(operation, context);
          entry = { jobId, reservation, active: true, dispatched: pending, needsBinding: !context, dispatchId: context?.dispatchId,
            ...(requestedIntent ? { requestedIntent } : {}), ...(requestedConfiguration ? { requestedConfiguration } : {}) };
          current = entry;
        }
        try {
          if (acquiringReservation && jobId && entry.requestedIntent) {
            const currentJob = inertBuiltInPublishJob(target, jobId);
            const expected = entry.requestedIntent;
            if (!currentJob || currentJob.jobId !== jobId || currentJob.targetLibraryPath !== expected.libraryPath
              || currentJob.artifactDigest !== expected.artifactDigest || currentJob.state !== expected.state) {
              entry.dispatched = true;
              await entry.reservation.markDispatchPossible();
              throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish intent changed during reservation acquisition");
            }
          }
          // Property getters on arbitrary providers may themselves dispatch.
          const trustedShape = !utilTypes.isProxy(target) && property === "executePublishJob"
            && Object.getPrototypeOf(target) === FinalCutProjectPublisher.prototype
            && [["executePublishJob", builtInPublishExecute], ["getPublishJob", builtInPublishGetJob],
              ["persistPublishJob", builtInPublishPersist], ["trackNativeDispatch", builtInPublishTrack]].every(([key, method]) =>
              typeof key === "string" && !Object.getOwnPropertyDescriptor(target, key)
              && Object.getOwnPropertyDescriptor(FinalCutProjectPublisher.prototype, key)?.value === method);
          if (acquiringReservation && !trustedShape) {
            entry.dispatched = true;
            await entry.reservation.markDispatchPossible();
            // A custom lookup may execute arbitrary provider code. Run it only
            // after durable uncertainty, then bind any eligible requested intent.
            if (jobId && entry.needsBinding) {
              const lookup = Reflect.get(target, "getPublishJob", target) as unknown;
              if (typeof lookup === "function") {
                const requested = Reflect.apply(lookup, target, [jobId]) as { jobId?: unknown; state?: unknown; targetLibraryPath?: unknown; artifactDigest?: unknown } | undefined;
                if (requested?.jobId !== undefined && requested.jobId !== jobId) {
                  throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish job identity mismatch");
                }
                if (requested?.state === "verification-pending") {
                  throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: unowned pending publish cannot be invoked again");
                }
                const path = requested?.targetLibraryPath;
                const digest = requested?.artifactDigest;
                if (requested?.state !== "verification-pending" && /^publish-job-[a-z0-9-]{1,80}$/.test(jobId)
                  && typeof path === "string" && path.length <= 4096 && isAbsolute(path) && path.endsWith(".fcpbundle")
                  && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
                  await entry.reservation.bindRecoveryContext({ kind: "publish", jobId, dispatchId: randomUUID(),
                    requestedTarget: { libraryPath: path }, artifactDigest: digest,
                    executorIdentity: null, nativeQuiescence: "unproven" });
                }
              }
            }
          }
          const value = trustedShape ? builtInPublishExecute : Reflect.get(target, property, target) as unknown;
          const track = trustedShape ? builtInPublishTrack : Reflect.get(target, "trackNativeDispatch", target) as unknown;
          if (typeof value !== "function") throw new Error("CAPABILITY_UNAVAILABLE: publisher operation is not available");
          if (acquiringReservation && jobId && property === "executePublishJob"
            && trustedShape) {
            const stores = ["publishJobs", "publishJobRuntime"].map((key) => Object.getOwnPropertyDescriptor(target, key)?.value);
            const ordinaryStores = stores.every((store: unknown) => !utilTypes.isProxy(store) && utilTypes.isMap(store)
              && Object.getPrototypeOf(store) === Map.prototype
              && !Object.getOwnPropertyDescriptor(store, "get") && !Object.getOwnPropertyDescriptor(store, "set") && !Object.getOwnPropertyDescriptor(store, "has")
              && Object.getOwnPropertyDescriptor(Map.prototype, "get")?.value === builtInMapGet
              && Object.getOwnPropertyDescriptor(Map.prototype, "set")?.value === builtInMapSet
              && Object.getOwnPropertyDescriptor(Map.prototype, "has")?.value === builtInMapHas);
            const job = ordinaryStores ? inertBuiltInPublishJob(target, jobId) : undefined;
            if (!ordinaryStores || (!job && builtInMapHas.call(stores[0], jobId))) {
              // A present but non-inert job may execute getters or identify a
              // different operation. Do not invoke it even after the marker.
              entry.dispatched = true;
              await entry.reservation.markDispatchPossible();
              throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish job identity cannot be inspected safely");
            }
            if (job) {
              const enabled = Object.getOwnPropertyDescriptor(target, "enabled");
              const directory = Object.getOwnPropertyDescriptor(target, "publishJobsDirectory");
              const configurationKeys = ["enabled", "liveState", "readCanonicalSnapshot", "sourcePath", "publishJobsDirectory"];
              const configurationUnchanged = Boolean(entry.requestedConfiguration && configurationKeys.every((key, index) => {
                const before = entry.requestedConfiguration?.[index];
                const after = Object.getOwnPropertyDescriptor(target, key);
                return before && after && "value" in before && "value" in after && Object.is(before.value, after.value);
              }));
              const safePersistence = Boolean(configurationUnchanged && directory && "value" in directory
                && (directory.value === undefined
                  || (typeof directory.value === "string" && !builtInMapHas.call(stores[1], jobId))));
              provenDisabled = (job.state === "awaiting-confirmation" || job.state === "awaiting-final-cut")
                && enabled?.value === false && safePersistence;
              const liveState = Object.getOwnPropertyDescriptor(target, "liveState");
              if (args[1] === true && enabled?.value === true && safePersistence
                && (job.state === "awaiting-confirmation" || job.state === "awaiting-final-cut")
                && liveState && "value" in liveState && liveState.value === undefined) {
                // This preflight uses only inert data and never invokes the
                // provider or its mutable dependencies.
                const blocked = { ...job, state: "awaiting-final-cut" as const, nextAction: "retry" as const, retryable: true,
                  error: { code: "FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE", message: "Final Cut project state verification is unavailable; retry this job when the live provider is ready" } };
                builtInPublishPersist.call(target, blocked);
                return blocked;
              }
              const readback = Object.getOwnPropertyDescriptor(target, "readCanonicalSnapshot");
              if (args[1] === true && enabled?.value === true && safePersistence
                && (job.state === "awaiting-confirmation" || job.state === "awaiting-final-cut")
                && liveState && "value" in liveState && typeof liveState.value === "function"
                && readback && "value" in readback && readback.value === undefined) {
                const failed = { ...job, state: "failed" as const, nextAction: "none" as const, retryable: false,
                  error: { code: "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE", message: "FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE: headed canonical timeline readback is not configured; no import was attempted" } };
                builtInPublishPersist.call(target, failed);
                return failed;
              }
              // A mismatching managed artifact can be rejected without invoking
              // the publisher or its tracker. Keep this synchronous so the
              // trusted store and publisher checks cannot race an await.
              const source = Object.getOwnPropertyDescriptor(target, "sourcePath");
              if (args[1] === true && enabled?.value === true && !provenDisabled
                && (job.state === "awaiting-confirmation" || job.state === "awaiting-final-cut")
                && !job.sourceTransactionId.startsWith("headless-rough-cut:")
                && typeof source?.value === "string" && source.value === job.sourcePath
                && safePersistence
                && managedArtifactChanged(job.sourcePath, job.artifactDigest)) {
                const failed = { ...job, state: "failed" as const, nextAction: "none" as const, retryable: false,
                  error: { code: "PUBLISH_SOURCE_CHANGED", message: "Managed FCPXML artifact changed after transaction verification" } };
                builtInPublishPersist.call(target, failed);
                return failed;
              }
            }
          }
          const invoke = async () => {
            // Once the provider is invoked, a missing callback is not proof of non-dispatch.
            if (!provenDisabled) entry!.dispatched = true;
            return Reflect.apply(value, target, args) as Promise<unknown>;
          };
          // Custom tracking code can defer invocation and return or throw first.
          if (!provenDisabled) entry.dispatched = true;
          // Record uncertainty before entering any untrusted tracker or provider.
          // Resumed verification reuses the already marked reservation.
          if (acquiringReservation && trustedShape && !provenDisabled) await entry.reservation.markDispatchPossible();
          if (!provenDisabled) await validateRoute(target, property as "executePublishJob" | "publishNewProject");
          const result: unknown = typeof track === "function"
            ? await Reflect.apply(track, target, [invoke, () => { entry!.dispatched = true; },
                ...(trustedShape && entry.dispatchId ? [{
                  dispatchId: entry.dispatchId, nativeReservationId: entry.reservation.reservationId,
                  ownsReservation: async () => (await recovery.inspectNativeReservation())?.reservationId === entry!.reservation.reservationId,
                }] : [])])
            : await invoke();
          if (entry.dispatched && result && typeof result === "object" && !Array.isArray(result)) {
            if (jobId) return retainedPublishGuidance(result, entry.reservation.reservationId, true);
            return { ...result, recoveryReservation: { status: "recovery-required", reservationId: entry.reservation.reservationId, reason: "native-quiescence-unproven" } };
          }
          return result;
        } finally {
          entry.active = false;
          if (!entry.dispatched) {
            await entry.reservation.release();
            if (current === entry) current = undefined;
          }
        }
      };
    },
  });

  // A readback request can never acquire a new operation or enter the dispatch path.
  async function verifyOwned(expected: FinalCutProjectPublishJob, preflight: () => Promise<void>) {
    const entry = current;
    if (!entry || entry.active || !entry.dispatched || entry.jobId !== expected.jobId || (expected.state !== "verification-pending" && expected.state !== "awaiting-user")) {
      throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: no settled verification owner");
    }
    entry.active = true;
    try {
      const checkOwner = async () => {
        const observed = await recovery.inspectNativeReservation();
        if (observed?.reservationId !== entry.reservation.reservationId
          || !sameStoredJob(provider.getPublishJob(expected.jobId), expected)) {
          throw new Error("FINAL_CUT_CANONICAL_RECOVERY_REQUIRED: publish evidence changed");
        }
      };
      await checkOwner();
      await preflight();
      await checkOwner();
      if (expected.state === "awaiting-user" || expected.handoff.newLibrary) {
        if (!entry.dispatchId || entry.dispatchId !== expected.reconciliation?.dispatchId
          || expected.reconciliation.nativeReservationId !== entry.reservation.reservationId) throw new Error("PUBLISH_ASSISTANCE_UNAVAILABLE");
        const correlation = {
          dispatchId: entry.dispatchId, nativeReservationId: entry.reservation.reservationId,
          ownsReservation: async () => (await recovery.inspectNativeReservation())?.reservationId === entry.reservation.reservationId,
        };
        return expected.state === "awaiting-user"
          ? await provider.verifyAssistedSave(expected.jobId, correlation)
          : await provider.verifyPublishJob(expected.jobId, correlation);
      }
      return await provider.verifyPublishJob(expected.jobId);
    } finally {
      entry.active = false;
    }
  }
  return { publisher, verifyOwned };
}

function inertBuiltInPublishJob(target: object, jobId: string): FinalCutProjectPublishJob | undefined {
  if (utilTypes.isProxy(target) || Object.getPrototypeOf(target) !== FinalCutProjectPublisher.prototype
    || Object.getOwnPropertyDescriptor(target, "getPublishJob")
    || Object.getOwnPropertyDescriptor(FinalCutProjectPublisher.prototype, "getPublishJob")?.value !== builtInPublishGetJob) return undefined;
  const store = Object.getOwnPropertyDescriptor(target, "publishJobs")?.value;
  if (utilTypes.isProxy(store) || !utilTypes.isMap(store) || Object.getPrototypeOf(store) !== Map.prototype
    || Object.getOwnPropertyDescriptor(Map.prototype, "get")?.value !== builtInMapGet) return undefined;
  const job: unknown = builtInMapGet.call(store, jobId);
  const seen = new Set<object>();
  const inert = (value: unknown): boolean => {
    if (value === null || ["string", "boolean", "number", "undefined"].includes(typeof value)) return true;
    if (typeof value !== "object" || utilTypes.isProxy(value) || seen.has(value) || seen.size >= 10_000) return false;
    seen.add(value);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
    return Reflect.ownKeys(value).every((key) => {
      if (typeof key !== "string") return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return Boolean(descriptor && "value" in descriptor && inert(descriptor.value));
    });
  };
  return inert(job) && job && typeof job === "object" ? structuredClone(job) as FinalCutProjectPublishJob : undefined;
}

function managedArtifactChanged(path: string, digest: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) return false;
    return createHash("sha256").update(readFileSync(fd, "utf8")).digest("hex") !== digest;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isBuiltinImportObservationUnavailable(provider: NativeFinalCutEditor | undefined): boolean {
  if (!provider || utilTypes.isProxy(provider) || Object.getPrototypeOf(provider) !== FinalCutNativeAutomationAdapter.prototype) return false;
  const observer = Object.getOwnPropertyDescriptor(provider, "importSourceObserver");
  if (!observer || !("value" in observer) || observer.value !== undefined) return false;
  return ["importMedia", "executeImportMediaDirectory", "capabilities"].every((key) =>
    !Object.getOwnPropertyDescriptor(provider, key)
      && Object.getOwnPropertyDescriptor(FinalCutNativeAutomationAdapter.prototype, key)?.value === builtInNativeMethods.get(key));
}

function withRecoveryCheckpointGuard<T extends object>(
  provider: T,
  recovery: Pick<FileCanonicalRecoveryGuard, "assertClear" | "beginNative">,
  allowedMethods: readonly PropertyKey[] = [],
  reservedMethods: readonly PropertyKey[] = [],
  reservationKind: "native" | "disposable" = "native",
): T {
  const allowed = new Set(allowedMethods);
  const reserved = new Set(reservedMethods);
  const contextMethods = new Set<PropertyKey>(["focusTimeline", "selectMedia", "selectOccurrence", "selectCanonicalOccurrence"]);
  const searchMethods = new Set<PropertyKey>(["searchMedia", "searchMediaForCanonicalTarget", "searchTitles", "searchTransitions"]);
  return new Proxy(provider, {
    get(target, property) {
      if (!reserved.has(property)) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (allowed.has(property)) return value.bind(target);
        return async (...args: unknown[]) => {
          await recovery.assertClear();
          return Reflect.apply(value, target, args);
        };
      }
      // Inspect descriptors without invoking provider accessors while another
      // native reservation may be held. Unknown proxy shapes stay guarded.
      if (!utilTypes.isProxy(target)) {
        let object: object | null = target;
        while (object && !utilTypes.isProxy(object)) {
          const descriptor = Object.getOwnPropertyDescriptor(object, property);
          if (descriptor) {
            if ("value" in descriptor && typeof descriptor.value !== "function") return descriptor.value;
            break;
          }
          object = Object.getPrototypeOf(object);
        }
        if (!object) return undefined;
      }
      return async (...args: unknown[]) => {
        if (reserved.has(property)) {
          const reservation = await recovery.beginNative(`native.${reservationKind === "disposable" ? "disposable." : ""}${String(property).toLowerCase()}`);
          // Reject a disabled operation without invoking any adapter code. For all
          // other cases, callbacks and mutable internals may schedule dispatch.
          const disabledPreflight = !utilTypes.isProxy(target)
            && Object.getPrototypeOf(target) === FinalCutNativeAutomationAdapter.prototype
            && Object.getOwnPropertyDescriptor(target, "enabled")?.value === false
            && Reflect.ownKeys(target).every((key) => {
              const descriptor = Object.getOwnPropertyDescriptor(target, key);
              return Boolean(descriptor && "value" in descriptor);
            })
            && [...builtInNativeMethods].every(([key, method]) => key === "constructor" || typeof method !== "function"
              || (!Object.getOwnPropertyDescriptor(target, key)
                && Object.getOwnPropertyDescriptor(FinalCutNativeAutomationAdapter.prototype, key)?.value === method));
          const untrustedProvider = !disabledPreflight;
          let dispatched = untrustedProvider;
          try {
            if (untrustedProvider) await reservation.markDispatchPossible();
            if (disabledPreflight) {
              if (property === "focusTimeline") {
                await reservation.release();
                return disabledNativeFocusContext();
              }
              throw new Error("CAPABILITY_UNAVAILABLE: Final Cut native writes are disabled");
            }
            const value = Reflect.get(target, property, target) as unknown;
            const track = Reflect.get(target, "trackNativeDispatch", target) as unknown;
            if (typeof value !== "function") throw new Error("CAPABILITY_UNAVAILABLE: native operation is not available");
            const invoke = async () => Reflect.apply(value, target, args) as Promise<unknown>;
            const result: unknown = typeof track === "function"
              ? await Reflect.apply(track, target, [invoke, () => { dispatched = true; }])
              : await invoke();
            const evidence = result as { status?: unknown; undone?: unknown; beforeDigest?: unknown; restoredDigest?: unknown; verification?: { verified?: unknown; passed?: unknown } } | null;
            const restored = typeof evidence?.beforeDigest === "string" && /^[a-f0-9]{64}$/.test(evidence.beforeDigest)
              && evidence.restoredDigest === evidence.beforeDigest;
            const media = (value: unknown): boolean => {
              if (!value || typeof value !== "object") return false;
              const item = value as { mediaHandle?: unknown; verification?: { verified?: unknown; stage?: unknown } };
              return typeof item.mediaHandle === "string" && item.mediaHandle.length > 0
                && item.verification?.verified === true && item.verification.stage === "post-import-browser-discovery";
            };
            const directory = result as { status?: unknown; partial?: unknown; importedCount?: unknown; failedCount?: unknown; files?: unknown; results?: unknown } | null;
            const verifiedDirectory = (): boolean => {
              if (directory?.status !== "completed" || directory.partial !== false || directory.failedCount !== 0
                || !Array.isArray(directory.files) || directory.files.length === 0
                || directory.importedCount !== directory.files.length || !Array.isArray(directory.results)
                || directory.results.length !== directory.files.length) return false;
              const expected = new Set<string>();
              for (const file of directory.files as Array<{ sourcePath?: unknown }>) {
                if (!file || typeof file.sourcePath !== "string" || !file.sourcePath || expected.has(file.sourcePath)) return false;
                expected.add(file.sourcePath);
              }
              const handles = new Set<string>();
              for (const entry of directory.results as Array<{ status?: unknown; sourcePath?: unknown; media?: unknown }>) {
                if (!entry || entry.status !== "imported" || typeof entry.sourcePath !== "string"
                  || !expected.delete(entry.sourcePath) || !media(entry.media)) return false;
                const item = entry.media as { sourcePath?: unknown; mediaHandle: string };
                if (item.sourcePath !== entry.sourcePath || handles.has(item.mediaHandle)) return false;
                handles.add(item.mediaHandle);
              }
              return expected.size === 0;
            };
            const preview = typeof property === "string" && property.startsWith("preview");
            const prepared = result as { previewToken?: unknown; available?: unknown; status?: unknown; occurrences?: unknown; selected?: unknown } | null;
            const verified = preview ? typeof prepared?.previewToken === "string" && prepared.previewToken.length > 0
              : contextMethods.has(property) ? prepared?.available === true
              : searchMethods.has(property) ? Array.isArray(result)
              : property === "locateOccurrence" || property === "locateOccurrenceForCanonicalTarget" ? ["none", "unique", "ambiguous"].includes(String(prepared?.status)) && Array.isArray(prepared?.occurrences)
              : property === "targetMedia" ? prepared?.status === "unique" && prepared.selected === true
              : property === "importMedia" ? media(result)
              : property === "executeImportMediaDirectory" ? verifiedDirectory()
              : reservationKind === "disposable"
              ? property === "undo"
                ? evidence?.undone === true && evidence.verification?.passed === true && restored
                : (evidence?.status === "VERIFIED" && evidence.verification?.passed === true)
                  || (evidence?.status === "ROLLED_BACK" && restored)
              : evidence?.verification?.verified === true && (property !== "undo" || evidence.undone === true);
            if (!untrustedProvider && (verified || (!dispatched && contextMethods.has(property) && prepared?.available === false))) {
              await reservation.release();
            } else {
              recordRetainedNativeReservation(result);
            }
            return result;
          } catch (error) {
            if (dispatched) throw recordPossibleNativeDispatch(error);
            await reservation.release();
            throw error;
          }
        }
        throw new Error("CAPABILITY_UNAVAILABLE: native operation is not available");
      };
    },
  });
}

function withBuildAlignmentGuard<T extends object>(
  provider: T,
  assertAlignment: () => Promise<void>,
  synchronousMethods: readonly PropertyKey[] = [],
): T {
  const synchronous = new Set(synchronousMethods);
  return new Proxy(provider, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function" || synchronous.has(property)) return value;
      return async (...args: unknown[]) => {
        await assertAlignment();
        return Reflect.apply(value, target, args);
      };
    },
  });
}

function requireArtifactTransaction(
  runtime: AgentVideoRuntime,
  transactionId: string,
  artifactPath: string,
) {
  const transaction = runtime.getTransaction(transactionId);
  const target = transaction.target;
  if (target?.kind !== "artifact" || resolvePath(target.artifactPath) !== resolvePath(artifactPath.trim())) {
    throw new Error(`TARGET_MISMATCH: transaction ${transactionId} is not bound to artifact ${artifactPath}`);
  }
  return transaction;
}

async function requireEditingRoute(
  runtime: AgentVideoRuntime,
  options: McpServerOptions,
  operation: EditingRouteOperation,
  path?: "headless" | "headed",
  editType?: EditingRouteEditType,
): Promise<void> {
  const route = resolveEditingRoute({
    operation,
    ...(path ? { path } : {}),
    ...(editType ? { editType } : {}),
  }, await editingRouteContext(runtime, options));
  if (route.status === "headless-selected") {
    throw new Error("HEADLESS_ROUTE_SELECTED: use the headless.project and headless.edit tools for the default Framekit SSoT path");
  }
  if (route.status !== "editor-selected") {
    throw new Error(`${route.reason.code}: ${route.reason.message}`);
  }
}

function requiresHeadedPublishingRoute(publisher: FinalCutProjectPublisher): boolean {
  return publisher.executionMode() !== "background-capable";
}

async function editingRouteContext(
  runtime: AgentVideoRuntime,
  options: McpServerOptions,
): Promise<EditorRoutingContext> {
  const connection = await effectiveConnectionStatus(runtime, options);
  let nativeReadiness: Awaited<ReturnType<NativeFinalCutEditor["inspect"]>>["readiness"] | undefined;
  if (options.nativeEditor && typeof options.nativeEditor.inspect === "function") {
    try {
      nativeReadiness = (await options.nativeEditor.inspect()).readiness;
    } catch {
      nativeReadiness = undefined;
    }
  }
  let editor: Awaited<ReturnType<typeof inspectMcpEditor>> | undefined;
  try {
    editor = await inspectMcpEditor(runtime, options);
  } catch {
    editor = undefined;
  }
  return {
    connection,
    ...(editor ? { editor } : {}),
    ...headlessRoutingContext(options),
    ...(options.nativeEditor ? { native: { ...options.nativeEditor.capabilities() } } : {}),
    ...(nativeReadiness ? { nativeReadiness } : {}),
  };
}

function headlessRoutingContext(options: McpServerOptions): Pick<EditorRoutingContext, "headless"> {
  return options.headlessProjects ? {
    headless: {
      available: true,
      backend: "framekit-project-store",
      guarantee: "canonical-write",
      // The legacy timeline.edit surface also includes unsupported operations.
      supportedOperations: HEADLESS_TIMELINE_EDIT_TYPES.map((editType) => `timeline.edit:${editType}`),
    },
  } : {};
}
