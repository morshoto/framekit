import { createHash } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { homedir } from "node:os";
import { join } from "node:path";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import {
  createCommandAnalyzers,
  selectAnalyzerEnvironment,
  createFinalCutLiveAdapter,
  FinalCutLiveAdapter,
  FcpxmlDocumentAdapter,
  FinalCutAssetRegistry,
  FinalCutMediaRegistry,
  FinalCutConnectionManager,
  assertCanonicalProviderConfiguration,
  FinalCutCanonicalNativeProvider,
  FileCanonicalRecoveryGuard,
  FinalCutCanonicalSnapshotSource,
  FinalCutLibraryInspectionProvider,
  inspectFinalCutConsole,
  FinalCutNativeAutomationAdapter,
  createFinalCutNativeTargetResolver,
  DisposableNativeEditWorkflow,
  FinalCutBackgroundMaterializationPublisher,
  FinalCutProjectPublisher,
  readPersistedPublishRecord,
  createImportedProjectOpener,
  parseFinalCutProjectPublishRoute,
  FinalCutVideoExporter,
  FinalCutSessionAdapter,
  createNativeOperationLease,
  createDisposableNativeOperationSession,
  isFinalCutVideoProbeAvailable,
} from "@framekit/final-cut";
import { FixtureAudioAnalyzer, FixtureMetadataAnalyzer, FixtureSpeechAnalyzer, FixtureVisualAnalyzer } from "@framekit/testkit";
import { AgentVideoRuntime, createTelemetryFromEnv, FileAnalysisArtifactStore, JsonSpeechReviewStore, JsonCreativeBriefStore, JsonSemanticMediaIndexStore, verifyLocalMediaSource } from "@framekit/runtime";
import { EditorialMemoryService, assertCreativeBriefProjectBinding, HeadlessCreativeBriefService, HeadlessProjectService } from "@framekit/headless-application";
import { assertRequiredBuildAlignment, createMcpServer } from "./server.js";
import { HeadlessDecisionPlanService } from "./headless-decision-plan.js";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";
import { createCanonicalSessionChangeSource } from "./headless-sessions.js";
import { createCanonicalNativeSnapshotReader } from "./canonical-native-snapshot.js";
import { analyzeReferenceStyle, decodeMotion, discoveryIdentity, discoverSourceIntervals, FfmpegMediaMetadataProbe, FfmpegRenderVerifier, FfmpegTimelineRenderer, FfmpegStoryboardRenderer, FfmpegRenderFrameExtractor, inspectSourceSignal, readMusicLevels } from "@framekit/headless-renderer";
import { shouldConfigureFinalCutProjectPublisher } from "./final-cut-runtime-config.js";
import { resolveTelemetryEditorMode, resolveTelemetryInstallChannel } from "./telemetry.js";
import { FRAMEKIT_VERSION } from "./version.js";

const fixture = new InMemoryEditorAdapter({
  projectId: "project-1",
  projectName: "Phase 2 Fixture",
  timelineId: "timeline-1",
  timelineName: "Main Edit",
  clips: [
    { id: "clip-1", mediaId: "media-1", name: "Interview", start: 0, duration: 10, track: 1 },
  ],
  media: [{
    mediaId: "media-1",
    source: "interview.wav",
    speech: { words: [{ text: "um", start: 0, end: 0.3, confidence: 0.98, filler: true }] },
    audio: { integratedLufs: -18, truePeakDb: -3, silenceMs: 120 },
    visual: {
      scenes: [{ id: "scene-1", start: 0, end: 10, label: "interview", confidence: 0.97 }],
      subjects: [{ id: "subject-1", label: "person", confidence: 0.99, start: 0, end: 10 }],
      motion: { score: 0.12, label: "low" },
      keyframes: [{ time: 1, source: "interview.wav", labels: ["person", "interview"] }],
    },
    metadata: {
      environments: [{ value: "studio", confidence: 0.91 }],
      timeOfDay: [{ value: "day", confidence: 0.88 }],
      moods: [{ value: "focused", confidence: 0.86 }],
      usableRanges: [{ start: 0, end: 10 }],
    },
  }],
  assets: [{
    id: "transition-cross-dissolve",
    kind: "transition",
    name: "Cross Dissolve",
    vendor: "Framekit Fixture",
    metadata: { durationFrames: 12 },
  }],
  frames: [{
    position: { value: "24", timescale: "24" },
    timecode: "00:00:01:00",
    image: {
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      mimeType: "image/png",
      width: 1,
      height: 1,
    },
  }],
});

const framekitStateDirectory = process.env.FRAMEKIT_STATE_DIR ?? join(homedir(), ".framekit");
const liveMode = process.env.FRAMEKIT_EDITOR === "final-cut-live";
const headlessFinalCut = liveMode && process.env.FRAMEKIT_FINAL_CUT_HEADLESS === "1";
const fcpxmlPath = liveMode ? process.env.FRAMEKIT_FCPXML_PATH : undefined;
const canonicalNativeProviderEnabled = liveMode && process.env.FRAMEKIT_FINAL_CUT_CANONICAL_PROVIDER === "native";
if (canonicalNativeProviderEnabled && headlessFinalCut) {
  throw new Error("FINAL_CUT_CANONICAL_NATIVE_REQUIRES_HEADED: set FRAMEKIT_FINAL_CUT_HEADLESS=0 for the native provider");
}
if (canonicalNativeProviderEnabled && process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES !== "1") {
  throw new Error("FINAL_CUT_CANONICAL_NATIVE_REQUIRES_WRITES: set FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1 for the native provider");
}
const canonicalProviderRequired = liveMode
  && process.env.FRAMEKIT_FINAL_CUT_CANONICAL_REQUIRED === "1"
  && !canonicalNativeProviderEnabled;
assertCanonicalProviderConfiguration({ required: canonicalProviderRequired || canonicalNativeProviderEnabled, fcpxmlPath });
const connection = liveMode
  ? new FinalCutConnectionManager({
      headless: headlessFinalCut,
      canonicalProviderRequired,
      existingSocketOnly: process.env.FRAMEKIT_FINAL_CUT_EXISTING_SOCKET_ONLY === "1",
    })
  : undefined;
const offlineHeadless = headlessFinalCut && process.env.FRAMEKIT_AUTO_CONNECT !== "1";
const autoConnect = liveMode && !offlineHeadless && process.env.FRAMEKIT_AUTO_CONNECT !== "0";
const canonicalRecovery = liveMode
  ? new FileCanonicalRecoveryGuard(join(framekitStateDirectory, "canonical-recovery", "pending.json"))
  : undefined;
const startAutoConnect = () => connection?.startAutoConnect(() => canonicalRecovery!.assertClear());
// Delay connection until a live request. A restarted client may only need a saved receipt.
// Capability discovery also reads the live adapter without the connection manager.
const liveAdapter = offlineHeadless
  ? new FinalCutLiveAdapter({
      async request() {
        throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut editor state is disabled for this headless session");
      },
    })
  : liveMode ? createFinalCutLiveAdapter() : undefined;
const backgroundLibraryProvider = liveMode ? new FinalCutLibraryInspectionProvider() : undefined;
const nativeOperationLease = autoConnect
  ? createNativeOperationLease(
      () => connection?.stopAutoConnect(),
      startAutoConnect,
    )
  : undefined;
const nativeEditor = liveMode
  ? new FinalCutNativeAutomationAdapter({
      enabled: !headlessFinalCut && process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES === "1",
      liveState: () => liveAdapter!.readLiveState(),
      nativeOperationLease,
    })
  : undefined;
const canonicalNativeMutationEditor = canonicalNativeProviderEnabled
  ? new FinalCutNativeAutomationAdapter({
      enabled: true,
      liveState: () => liveAdapter!.readLiveState(),
      nativeOperationLease,
    })
  : nativeEditor;

const canonicalNativeTargetResolver = canonicalNativeProviderEnabled
  ? createFinalCutNativeTargetResolver(nativeEditor!)
  : undefined;

const canonicalNativeProvider = canonicalNativeProviderEnabled
  ? new FinalCutCanonicalNativeProvider({
      recoveryGuard: canonicalRecovery,
      live: liveAdapter!,
      native: {
        renameSelectedClip: async (name) => {
          const result = await canonicalNativeMutationEditor!.edit({ type: "rename-selected-clip", name });
          return { operationId: result.operationId, undoAvailable: result.undoAvailable };
        },
        trimSelectedClipToRange: async (range) => {
          const result = await canonicalNativeMutationEditor!.trimSelectedClipToRange(range);
          return { operationId: result.operationId, undoAvailable: result.undoAvailable };
        },
        addMarkerAtTime: async (marker) => {
          const result = await canonicalNativeMutationEditor!.addMarkerAtTime(marker);
          return { operationId: result.operationId, undoAvailable: result.undoAvailable };
        },
        rippleDeleteRange: async (range) => {
          const preview = await canonicalNativeMutationEditor!.previewDeleteRange(range);
          const result = await canonicalNativeMutationEditor!.executeDeleteRange(preview.previewToken);
          return { operationId: result.operationId, undoAvailable: result.undoAvailable };
        },
        setSelectedClipGain: async (gainDb) => {
           const result = await canonicalNativeMutationEditor!.edit({ type: "set-selected-clip-gain", gainDb });
           return { operationId: result.operationId, undoAvailable: result.undoAvailable };
        },
        undo: async (operationId) => {
          const result = await canonicalNativeMutationEditor!.undo(operationId);
          return { undone: result.undone, verification: result.verification };
        },
      },
      readSnapshot: createCanonicalNativeSnapshotReader(
        () => liveAdapter!.readLiveState(),
        (target) => new FinalCutCanonicalSnapshotSource({ readbackTarget: target }).readSnapshot(),
      ),
      resolveTarget: canonicalNativeTargetResolver!,
      backgroundCatalog: backgroundLibraryProvider,
    })
  : undefined;

const configuredAssetRoots = parseRoots(process.env.FRAMEKIT_FINAL_CUT_ASSET_ROOTS) ?? [];
const configuredMediaRoots = parseRoots(process.env.FRAMEKIT_FINAL_CUT_MEDIA_ROOTS) ?? [];

const editor = liveMode
  ? new FinalCutSessionAdapter({
      live: canonicalNativeProvider ?? liveAdapter!,
      ...(!canonicalNativeProvider && backgroundLibraryProvider
        ? { backgroundCatalog: backgroundLibraryProvider }
        : {}),
      ...(fcpxmlPath && !canonicalNativeProviderEnabled
        ? (() => {
            const document = new FcpxmlDocumentAdapter(fcpxmlPath);
            return { snapshot: document, mutation: document };
          })()
        : {}),
      assets: new FinalCutAssetRegistry({
        roots: configuredAssetRoots.length > 0 ? configuredAssetRoots : undefined,
        nativeTitleProvider: nativeEditor?.capabilities().titleDiscovery ? nativeEditor : undefined,
        nativeTransitionProvider: nativeEditor?.capabilities().transitionDiscovery ? nativeEditor : undefined,
      }),
      ...(configuredMediaRoots.length > 0
        ? { media: new FinalCutMediaRegistry({ roots: configuredMediaRoots }) }
        : {}),
    })
  : fixture;

const analyzers = liveMode
  ? createCommandAnalyzers({
      speechCommand: process.env.FRAMEKIT_SPEECH_ANALYZER,
      speechProviderVersion: process.env.FRAMEKIT_SPEECH_ANALYZER_VERSION,
      speechModelIdentity: process.env.FRAMEKIT_SPEECH_ANALYZER_MODEL_ID,
      speechModelAssetPath: process.env.FRAMEKIT_SPEECH_MODEL_ASSET_PATH,
      speechModelAssetSha256: process.env.FRAMEKIT_SPEECH_MODEL_ASSET_SHA256,
      speechVadModelAssetPath: process.env.FRAMEKIT_SILERO_VAD_MODEL?.trim() && process.env.FRAMEKIT_SILERO_VAD_SHA256?.trim()
        ? process.env.FRAMEKIT_SILERO_VAD_MODEL.trim() : undefined,
      speechVadModelAssetSha256: process.env.FRAMEKIT_SILERO_VAD_MODEL?.trim() && process.env.FRAMEKIT_SILERO_VAD_SHA256?.trim()
        ? process.env.FRAMEKIT_SILERO_VAD_SHA256.trim().toLowerCase() : undefined,
      speechRequireVad: process.env.FRAMEKIT_SPEECH_REQUIRE_VAD === "1",
      ...(process.env.FRAMEKIT_SPEECH_ENV_ALLOWLIST !== undefined
        ? { speechEnvironment: selectAnalyzerEnvironment(process.env.FRAMEKIT_SPEECH_ENV_ALLOWLIST, process.env) } : {}),
      audioCommand: process.env.FRAMEKIT_AUDIO_ANALYZER,
      audioProviderVersion: process.env.FRAMEKIT_AUDIO_ANALYZER_VERSION,
      visualCommand: process.env.FRAMEKIT_VISUAL_ANALYZER,
      visualProviderVersion: process.env.FRAMEKIT_VISUAL_ANALYZER_VERSION,
      visualModelIdentity: process.env.FRAMEKIT_VISUAL_ANALYZER_MODEL_ID,
      metadataCommand: process.env.FRAMEKIT_METADATA_ANALYZER,
      timeoutMs: parseTimeout(process.env.FRAMEKIT_ANALYZER_TIMEOUT_MS),
    })
  : {
      speechAnalyzer: new FixtureSpeechAnalyzer(),
      audioAnalyzer: new FixtureAudioAnalyzer(),
      visualAnalyzer: new FixtureVisualAnalyzer(),
      metadataAnalyzer: new FixtureMetadataAnalyzer(),
    };

const semanticMediaIndexStore = new JsonSemanticMediaIndexStore(join(framekitStateDirectory, "semantic-media-index.json"));
const runtime = new AgentVideoRuntime(editor, {
  ...analyzers,
  semanticMediaIndexStore,
});
const renderer = new FfmpegTimelineRenderer();
function describeProvider(analyzer?: { descriptor?: { version?: string } }) {
  // Configured command metadata may include paths, model IDs or credentials.
  const version = analyzer?.descriptor?.version;
  return {
    status: analyzer ? "configured" : "unconfigured",
    version: version && /^v?\d{1,8}(?:\.\d{1,8}){0,3}$/.test(version) ? version : "unknown",
  };
}
const headlessProjects = new HeadlessProjectService({
  directory: join(framekitStateDirectory, "projects"),
  protectedStateDirectory: framekitStateDirectory,
  mediaProbe: new FfmpegMediaMetadataProbe(),
  renderer,
  storyboard: new FfmpegStoryboardRenderer(),
  renderFrames: new FfmpegRenderFrameExtractor(),
  verifier: new FfmpegRenderVerifier(),
});
const disposableNative = liveMode && !headlessFinalCut && !fcpxmlPath && nativeEditor
  ? new DisposableNativeEditWorkflow({
      native: nativeEditor,
      readCanonicalSnapshot: () => runtime.inspectProject(),
      readCanonicalCapabilities: async () => (await runtime.inspectEditor()).capabilities,
      ...(nativeEditor ? {
        prepareTarget: async (target, snapshot) => {
          const occurrenceIndex = snapshot.timeline.clips.findIndex((clip) => clip.id === target.id) + 1;
          await nativeEditor.selectCanonicalOccurrence(target.name, occurrenceIndex);
        },
      } : {}),
    })
  : undefined;
const nativeOperationSession = disposableNative && nativeEditor
  ? createDisposableNativeOperationSession({ workflow: disposableNative, native: nativeEditor, recoveryGuard: canonicalRecovery })
  : undefined;
const publishEnabled = !headlessFinalCut && process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES === "1";
function configurePublisher(create: () => FinalCutProjectPublisher) {
  try { return create(); }
  catch (error) {
    // Keep passive inspection available, with dispatch disabled for an inconsistent store.
    if (error instanceof Error && error.message.startsWith("PUBLISH_JOB_STORE_INVALID")) return undefined;
    throw error;
  }
}
const validationCommit = process.env.FRAMEKIT_VALIDATION_COMMIT?.trim() || undefined;
async function assertHandoffEligible() {
  if ((await inspectFinalCutConsole()).state !== "unlocked" || await connection?.inspectHost() !== "running") {
    throw new Error("FINAL_CUT_PUBLISH_OPEN_BLOCKED: require an unlocked console and running host");
  }
  await assertRequiredBuildAlignment(runtime, { validationCommit });
  const permissions = await backgroundLibraryProvider?.inspectPermissions();
  if (!permissions?.automation || !permissions.accessibility) {
    throw new Error("FINAL_CUT_PUBLISH_OPEN_BLOCKED: Automation and Accessibility must be available");
  }
}

const projectPublisher = shouldConfigureFinalCutProjectPublisher({
  liveMode,
  fcpxmlPath,
  canonicalNativeProviderEnabled,
})
  ? configurePublisher(() => new FinalCutProjectPublisher({
      inspectPermissions: () => backgroundLibraryProvider!.inspectPermissions(),
      inspectCatalog: () => backgroundLibraryProvider!.inspectRunningCatalog(),
      projectOpener: publishEnabled && backgroundLibraryProvider ? createImportedProjectOpener(backgroundLibraryProvider, undefined, assertHandoffEligible) : undefined,
      requireEmptySession: process.env.FRAMEKIT_FINAL_CUT_E2E_EMPTY_SESSION === "1",
      enabled: publishEnabled,
      sourcePath: fcpxmlPath,
      publishJobDirectory: join(framekitStateDirectory, "publish-jobs"),
      publishJobsDirectory: join(framekitStateDirectory, "publish-jobs"),
      documentDelivery: liveAdapter!,
      publishRoute: parseFinalCutProjectPublishRoute(
        process.env.FRAMEKIT_FINAL_CUT_PUBLISH_ROUTE,
        Boolean(liveAdapter),
      ),
      liveState: () => liveAdapter!.readLiveState(),
      readCanonicalSnapshot: (targetBinding, identity) => new FinalCutCanonicalSnapshotSource({
        readbackTarget: { ...targetBinding, ...identity },
      }).readSnapshot(),
      targetBinding: (targetLibraryPath, identity) => {
        if (!targetLibraryPath || !backgroundLibraryProvider) {
          throw new Error("FINAL_CUT_PUBLISH_TARGET_BINDING_UNAVAILABLE: a target library path and Final Cut library catalog are required");
        }
        return backgroundLibraryProvider.resolveProjectBinding(targetLibraryPath, identity);
      },
      headlessSourceVerifier: async (request) => {
        const proof = await headlessProjects.verifyPublishableRoughCutTransaction({
          sourceTransactionId: request.sourceTransactionId,
          artifactPath: request.artifactPath,
          artifactDigest: request.artifactDigest,
        });
        return {
          targetLibraryUid: proof.targetLibraryUid,
          sourceMediaDigests: proof.sourceMediaDigests,
        };
      },
    }))
  : undefined;
const backgroundMaterializationCommand = liveMode
  ? process.env.FRAMEKIT_FINAL_CUT_BACKGROUND_MATERIALIZATION_COMMAND
  : undefined;
const sessionMaterializationPublisher = backgroundMaterializationCommand?.trim()
  ? new FinalCutBackgroundMaterializationPublisher({ command: backgroundMaterializationCommand })
  : undefined;
const videoExportProbeAvailable = liveMode && !headlessFinalCut && process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES === "1"
  ? await isFinalCutVideoProbeAvailable()
  : false;
const videoExporter = liveMode && !headlessFinalCut && process.env.FRAMEKIT_FINAL_CUT_NATIVE_WRITES === "1" && videoExportProbeAvailable
  ? new FinalCutVideoExporter({
      enabled: true,
      probeAvailable: true,
      preflight: () => nativeEditor!.inspect(),
      nativeOperationLease,
    })
  : undefined;
const briefStoreForProject = (projectId: string) => new JsonCreativeBriefStore(join(framekitStateDirectory, "creative-briefs", `${createHash("sha256").update(projectId).digest("hex")}.json`),
  (binding, operation) => headlessProjects.withProjectLock(projectId, async (lockedProject) => {
    assertCreativeBriefProjectBinding(binding, await headlessProjects.open(projectId));
    return operation(lockedProject);
  }));
const analysisArtifacts = new FileAnalysisArtifactStore(join(framekitStateDirectory, "analysis-artifacts"));
const currentAnalysisProvider = async (kind: "speech" | "vad" | "audio") => {
  const analyzer = kind === "audio" ? analyzers.audioAnalyzer : analyzers.speechAnalyzer;
  if (analyzer && "verifyProviderIdentity" in analyzer && typeof analyzer.verifyProviderIdentity === "function") {
    await analyzer.verifyProviderIdentity();
  }
  return analyzer?.descriptor;
};

const telemetry = createTelemetryFromEnv(process.env, {
  resource: { serviceName: "framekit-mcp", serviceVersion: FRAMEKIT_VERSION },
});
const telemetryEditorMode = resolveTelemetryEditorMode({
  envEditor: process.env.FRAMEKIT_EDITOR,
  fcpxmlPath,
  canonicalNativeProviderEnabled,
  hasNativeEditor: Boolean(nativeEditor),
  hasHeadlessProjects: true,
});

const server = createMcpServer(runtime, {
  inspectHost: connection && (() => connection.inspectHost()),
  launchHost: connection && (() => connection.launchHost()),
  deliveryPreferencePath: join(framekitStateDirectory, "delivery-preference.json"),
  inspectDeliveryBuild: async () => (await liveAdapter?.inspect())?.identity.buildFingerprint,
  inspectConsole: async () => (await inspectFinalCutConsole()).state,
  telemetry,
  editorMode: telemetryEditorMode,
  processMode: liveMode && !headlessFinalCut ? "headed" : "headless",
  inspectPublishRecord: jobId => readPersistedPublishRecord(join(framekitStateDirectory, "publish-jobs"), jobId),
  connectionStatus: () => {
    if (autoConnect) startAutoConnect();
    return offlineHeadless ? connection?.getStatus() : connection?.ensureConnected({ allowEditorLaunch: false });
  },
  nativeEditor,
  disposableNative,
  nativeOperationSession,
  projectPublisher,
  publishPreflight: publishEnabled && projectPublisher ? (jobId) => projectPublisher.preflightPublishJob(jobId) : undefined,
  canonicalRecovery,
  ...(sessionMaterializationPublisher?.isAvailable() ? { sessionMaterializationPublisher } : {}),
  videoExporter,
  requireBuildAlignment: process.env.FRAMEKIT_REQUIRE_BUILD_ALIGNMENT === "1",
  validationCommit,
  sessionDirectory: join(framekitStateDirectory, "sessions"),
  sessionChangeSource: createCanonicalSessionChangeSource(() => runtime.inspectProject()),
  materializationDirectory: join(framekitStateDirectory, "materializations"),
  headlessProjects,
  decodeMotion,
  runtimeInfo: {
    renderer: { id: renderer.id, version: renderer.version },
    // Local source discovery declines sampling when a command provider is selected.
    localSampling: process.env.FRAMEKIT_VISUAL_ANALYZER ? "unavailable" : "configured",
    providers: {
      visual: describeProvider(analyzers.visualAnalyzer),
      speech: describeProvider(analyzers.speechAnalyzer),
      audio: describeProvider(analyzers.audioAnalyzer),
      metadata: describeProvider(analyzers.metadataAnalyzer),
    },
  },
  analyzeReferenceStyle,
  frameReview: {
    directory: join(framekitStateDirectory, "visual-reviews"),
    sharing: process.env.FRAMEKIT_VISUAL_REVIEW === "agent" ? "agent" : "local-review",
    discover: discoverSourceIntervals, identity: discoveryIdentity,
  },
  editorialMemory: new EditorialMemoryService({
    directory: join(framekitStateDirectory, "editorial-memory"),
    projects: headlessProjects, briefStore: briefStoreForProject, probe: new FfmpegMediaMetadataProbe(),
    visual: analyzers.visualAnalyzer, snapshot: projectSnapshotFromTimelineIr,
    analyze: (index, snapshot, mediaId) => new AgentVideoRuntime(editor, {
      semanticMediaIndexStore: index, visualAnalyzer: analyzers.visualAnalyzer,
    }).understandMediaInProject(mediaId, snapshot, () => verifyLocalMediaSource(snapshot.media.find(item => item.mediaId === mediaId)!)),
  }),
  headlessBriefs: new HeadlessCreativeBriefService({
    openProject: (projectId) => headlessProjects.open(projectId),
    withProjectLock: (projectId, operation) => headlessProjects.withProjectLock(projectId, operation),
    storeForProject: briefStoreForProject,
    inspectSourceSignal,
    render: { inspect: (renderId) => headlessProjects.inspectRender(renderId), reverify: (renderId) => headlessProjects.reverifyRender(renderId) },
  }),
  analysisEvidence: { index: semanticMediaIndexStore, artifacts: analysisArtifacts,
    currentProvider: currentAnalysisProvider },
  headlessDecisionPlans: new HeadlessDecisionPlanService({
    reviews: new JsonSpeechReviewStore(join(framekitStateDirectory, "speech-reviews"), analysisArtifacts),
    readMusicLevels,
    readProject: async (projectId) => projectSnapshotFromTimelineIr((await headlessProjects.open(projectId)).timeline),
    storeForProject: briefStoreForProject, artifacts: analysisArtifacts, index: semanticMediaIndexStore, verifySource: verifyLocalMediaSource,
    currentProvider: currentAnalysisProvider,
  }),
});
const transport = new StdioServerTransport();
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  connection?.stopAutoConnect();
  process.stderr.write(`framekit MCP server shutting down (${signal})\n`);
  await transport.close();
  await server.close();
  await telemetry.shutdown().catch(() => undefined);
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.stdin.once("end", () => void shutdown("stdin"));

await server.connect(transport);
telemetry.recordServerStart({
  transport: "stdio",
  editorMode: telemetryEditorMode,
  installChannel: resolveTelemetryInstallChannel(import.meta.url),
});

function parseTimeout(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

function parseRoots(value: string | undefined): string[] | undefined {
  const roots = value
    ?.split(process.platform === "win32" ? ";" : ":")
    .map((root) => root.trim())
    .filter(Boolean);
  return roots && roots.length > 0 ? roots : undefined;
}
