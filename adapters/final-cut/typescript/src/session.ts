import {
  projectSelectionMode,
  reconcileProjectCatalog,
  validateProjectCatalog,
  withCanonicalTimelineMode,
  withCapabilityFamilies,
} from "@framekit/runtime";
import type {
  ContextRevision,
  CapabilityInspectionOptions,
  EditOperation,
  EditorAsset,
  EditorIdentity,
  EditorPort,
  EditorLiveState,
  EditorChange,
  AssetSearchQuery,
  MediaContext,
  MediaSearchQuery,
  LiveEditorStatePort,
  ProjectSnapshot,
  ProjectCatalog,
  ProjectSelection,
  ProjectSelectionResult,
  RuntimeCapabilities,
  ManagedArtifact,
  WorkflowOperation,
} from "@framekit/runtime";

interface FinalCutSessionOptions {
  snapshot?: EditorPort;
  mutation?: EditorPort;
  live?: LiveEditorStatePort & Partial<Pick<EditorPort, "sourceAnalysisUnavailableReason" | "readProject" | "apply" | "restore" | "previewTransaction" | "applyTransaction" | "takeTransactionRevision" | "withCanonicalReadScope">> & {
    getIdentity(): Promise<EditorIdentity>;
    getCapabilities(options?: CapabilityInspectionOptions): Promise<RuntimeCapabilities>;
    listProjects?(): Promise<ProjectCatalog>;
    selectProject?(selection: ProjectSelection): Promise<ProjectSelectionResult>;
  };
  assets?: Pick<EditorPort, "listAssets">;
  media?: Pick<EditorPort, "listMedia">;
  backgroundCatalog?: {
    listProjects(): Promise<ProjectCatalog>;
    backend?: string;
  };
}

/** Composes the independent Final Cut live, snapshot, and mutation surfaces. */
export class FinalCutSessionAdapter implements EditorPort, LiveEditorStatePort {
  public constructor(private readonly options: FinalCutSessionOptions) {}

  public get sourceAnalysisUnavailableReason(): string | undefined {
    return (this.options.snapshot ?? this.options.live)?.sourceAnalysisUnavailableReason;
  }

  public withCanonicalReadScope<T>(operation: () => Promise<T>): Promise<T> {
    const provider = this.options.snapshot ?? this.options.live;
    return provider?.withCanonicalReadScope?.(operation) ?? operation();
  }

  public async getIdentity(): Promise<EditorIdentity> {
    if (this.options.snapshot && this.options.live) {
      try {
        const live = await this.options.live.getIdentity();
        return {
          name: "Final Cut Pro",
          version: live.version,
          backend: "final-cut-session",
          ...(live.buildFingerprint ? { buildFingerprint: live.buildFingerprint } : {}),
        };
      } catch {
        return { name: "Final Cut Pro", version: "FCPXML + live", backend: "final-cut-session" };
      }
    }
    if (this.options.snapshot) return this.options.snapshot.getIdentity();
    const liveOnly = this.pureLiveProvider();
    if (liveOnly) {
      return liveOnly.getIdentity();
    }
    if (this.options.live) {
      try {
        return await this.options.live.getIdentity();
      } catch {
        return { name: "Final Cut Pro", version: "unknown", backend: "final-cut-session" };
      }
    }
    return { name: "Final Cut Pro", version: "unknown", backend: "final-cut-session" };
  }

  public async getManagedArtifact(): Promise<ManagedArtifact> {
    if (this.options.snapshot?.getManagedArtifact) return this.options.snapshot.getManagedArtifact();
    throw new Error("CAPABILITY_UNAVAILABLE: managed FCPXML artifact");
  }

  public async getManagedArtifactDigest(): Promise<string | undefined> {
    return this.options.snapshot?.getManagedArtifactDigest?.();
  }

  public async getCapabilities(options: CapabilityInspectionOptions = {}): Promise<RuntimeCapabilities> {
    const snapshot = await this.options.snapshot?.getCapabilities(options);
    const mutation = await this.options.mutation?.getCapabilities(options);
    const liveOnly = this.pureLiveProvider();
    const live = liveOnly
      ? withCanonicalTimelineMode(await liveOnly.getCapabilities(options))
      : await optionalCapabilities(this.options.live, options);
    const hasExplicitDocumentPair = Boolean(this.options.snapshot && this.options.mutation);
    const useLiveCanonical = !this.options.snapshot && !this.options.mutation;
    const liveSnapshot = Boolean(
      useLiveCanonical
      && live?.editor.timelineSnapshotRead
      && live.editor.canonicalTimelineMode !== "metadata-only"
      && this.options.live?.readProject
    );
    const liveMutation = Boolean(
      liveSnapshot
      && live?.editor.canonicalTimelineMode === "canonical-write"
      && this.options.live?.apply
      && this.options.live.restore
    );
    const operationRuntimeCapabilities = hasExplicitDocumentPair
      ? mutation
      : liveMutation
        ? live
        : snapshot;
    const operationCapabilities = operationRuntimeCapabilities?.editor;
    const projectSelectionCapabilities = snapshot?.editor.projectSelection ? snapshot.editor : live?.editor;
    const operationAdapter = hasExplicitDocumentPair
      ? this.options.mutation
      : liveMutation
        ? this.options.live
        : this.options.snapshot;
    const readCapabilities = snapshot ?? (liveSnapshot ? live : undefined);
    const readAdapter = this.options.snapshot ?? (liveSnapshot ? this.options.live : undefined);
    const hasTransactionMethods = Boolean(
      operationAdapter
      && typeof operationAdapter.previewTransaction === "function"
      && typeof operationAdapter.applyTransaction === "function",
    );
    const canReadAfterWrite = Boolean(
      readAdapter?.readProject
      && readCapabilities?.editor.readAfterWrite
      && operationCapabilities?.readAfterWrite
      && operationAdapter?.restore
      && operationCapabilities?.rollback,
    );
    const compositeTransactions = Boolean(
      operationCapabilities?.compositeTransactions
      && hasTransactionMethods
      && canReadAfterWrite,
    );
    const operationFamilies = operationRuntimeCapabilities?.families;
    const readFamilies = readCapabilities?.families
      ?? (!this.options.snapshot && !this.options.mutation ? live?.families : undefined);
    const backgroundMediaDiscovery = Boolean(this.options.media?.listMedia);
    const backgroundLibraryInspection = Boolean(
      operationCapabilities?.backgroundLibraryInspection
      || this.options.backgroundCatalog
      || (!this.options.snapshot
        && this.options.live?.listProjects
        && live?.editor.projectCatalogRead
        && live.editor.canonicalTimelineMode === "metadata-only"),
    );
    const backgroundLibrary = backgroundLibraryInspection
      ? readFamilies?.observation.library.available
        ? readFamilies.observation.library
        : {
            available: true,
            backend: "final-cut-background-library",
            guarantee: "observed" as const,
          }
      : false;
    const snapshotSelection = Boolean(
      snapshot?.editor.projectSelection
      && this.options.snapshot?.selectProject
      && projectSelectionMode(snapshot.editor) !== "unavailable",
    );
    const liveSelection = Boolean(
      !this.options.snapshot
      && live?.editor.projectSelection
      && this.options.live?.selectProject
      && projectSelectionMode(live.editor) !== "unavailable",
    );
    const projectSelection = snapshotSelection || liveSelection;
    const selectionCapabilities = this.options.snapshot ? snapshot?.editor : live?.editor;
    const selectionMode = projectSelection && selectionCapabilities
      ? projectSelectionMode(selectionCapabilities)
      : "unavailable";
    return withCapabilityFamilies({
      editor: {
        ...operationCapabilities,
        projectRead: Boolean(snapshot?.editor.projectRead || (liveSnapshot && live?.editor.projectRead)),
        timelineSnapshotRead: Boolean(readCapabilities?.editor.timelineSnapshotRead),
        timelineWrite: Boolean(operationCapabilities?.timelineWrite),
        timelineArtifactWrite: Boolean(operationCapabilities?.timelineArtifactWrite),
        readAfterWrite: canReadAfterWrite,
        incrementalChanges: Boolean(live?.editor.incrementalChanges),
        rollback: Boolean(operationCapabilities?.rollback && operationAdapter?.restore),
        assetDiscovery: Boolean(snapshot?.editor.assetDiscovery || this.options.assets?.listAssets),
        backgroundMediaDiscovery,
        backgroundTemplateDiscovery: Boolean(this.options.assets),
        backgroundLibraryInspection,
        liveStateRead: Boolean(live?.editor.liveStateRead),
        playheadWrite: Boolean(live?.editor.playheadWrite),
        frameCapture: false,
        playbackControl: Boolean(live?.editor.playbackControl),
        projectCatalogRead: Boolean(
          snapshot?.editor.projectCatalogRead
          || (!this.options.snapshot && live?.editor.projectCatalogRead)
          || this.options.backgroundCatalog,
        ),
        projectSelection,
        projectSelectionMode: selectionMode,
        compositeTransactions,
        singleOperationTransactions: Boolean(
          operationCapabilities?.singleOperationTransactions
          && hasTransactionMethods
          && canReadAfterWrite,
        ),
      },
      analyzers: {
        speechTranscribe: Boolean(snapshot?.analyzers.speechTranscribe || mutation?.analyzers.speechTranscribe || live?.analyzers.speechTranscribe),
        speechVad: Boolean(snapshot?.analyzers.speechVad || mutation?.analyzers.speechVad || live?.analyzers.speechVad),
        audioLoudness: Boolean(snapshot?.analyzers.audioLoudness || mutation?.analyzers.audioLoudness || live?.analyzers.audioLoudness),
        visualTrack: Boolean(snapshot?.analyzers.visualTrack || mutation?.analyzers.visualTrack || live?.analyzers.visualTrack),
      },
    }, {
      backend: "final-cut-session",
      observation: {
        library: backgroundLibrary,
        ...(backgroundMediaDiscovery ? {
          media: { available: true, backend: "filesystem-media", guarantee: "observed" as const },
        } : {}),
        ...(this.options.assets ? {
          assets: { available: true, backend: "filesystem-motion-template", guarantee: "observed" as const },
        } : {}),
      },
      canonicalDocument: {
        read: readFamilies?.canonicalDocument.read ?? Boolean(readCapabilities?.editor.timelineSnapshotRead),
        write: operationFamilies?.canonicalDocument.write
          ?? readFamilies?.canonicalDocument.write
          ?? Boolean(operationCapabilities?.timelineWrite),
        artifactWrite: operationFamilies?.canonicalDocument.artifactWrite ?? Boolean(operationCapabilities?.timelineArtifactWrite),
      },
      editing: {
        compositeTransactions: compositeTransactions,
        titlePlacement: operationFamilies?.editing.titlePlacement ?? Boolean(operationCapabilities?.titlePlacement),
        pictureInPicture: operationFamilies?.editing.pictureInPicture ?? false,
        masking: operationFamilies?.editing.masking ?? false,
      },
      editingBackend: operationFamilies?.editing.compositeTransactions.backend,
    });
  }

  public async previewTransaction(
    operations: WorkflowOperation[],
    expectedRevision: ContextRevision,
  ): Promise<ProjectSnapshot> {
    const provider = await this.routedTransactionProvider();
    if (!provider?.previewTransaction) {
      throw new Error("CAPABILITY_UNAVAILABLE: editor composite transaction preview");
    }
    return provider.previewTransaction(operations, expectedRevision);
  }

  public async applyTransaction(
    operations: WorkflowOperation[],
    expectedRevision: ContextRevision,
  ): Promise<ContextRevision | void> {
    const provider = await this.routedTransactionProvider();
    if (!provider?.applyTransaction) {
      throw new Error("CAPABILITY_UNAVAILABLE: editor composite transaction execution");
    }
    const committed = await provider.applyTransaction(operations, expectedRevision);
    return committed ?? provider.takeTransactionRevision?.(expectedRevision);
  }

  public async read(): Promise<ProjectSnapshot> {
    return this.readProject();
  }

  public async readProject(): Promise<ProjectSnapshot> {
    if (this.options.snapshot) return this.options.snapshot.readProject();
    return this.withCanonicalReadScope(async () => {
      const liveCapabilities = await optionalCapabilities(this.options.live);
      if (
        liveCapabilities?.editor.canonicalTimelineMode !== "metadata-only"
        && !this.options.mutation
        && liveCapabilities?.editor.timelineSnapshotRead
        && this.options.live?.readProject
      ) {
        return this.options.live.readProject();
      }
      throw new Error("CAPABILITY_UNAVAILABLE: Final Cut session has no snapshot provider");
    });
  }

  public async apply(operation: EditOperation, expectedRevision: ContextRevision): Promise<ContextRevision> {
    if (this.options.snapshot && this.options.mutation) {
      return this.options.mutation.apply(operation, expectedRevision);
    }
    const liveCapabilities = await optionalCapabilities(this.options.live);
    if (
      !this.options.snapshot
      && !this.options.mutation
      && liveCapabilities?.editor.canonicalTimelineMode === "canonical-write"
      && this.options.live?.apply
      && this.options.live.restore
    ) {
      return this.options.live.apply(operation, expectedRevision);
    }
    if (this.options.snapshot) {
      return this.options.snapshot.apply(operation, expectedRevision);
    }
    throw new Error("CAPABILITY_UNAVAILABLE: Final Cut session has no mutation provider");
  }

  public async restore(snapshot: ProjectSnapshot, expectedRevision: ContextRevision): Promise<void> {
    if (this.options.snapshot && this.options.mutation) {
      await this.options.mutation.restore(snapshot, expectedRevision);
      return;
    }
    const liveCapabilities = await optionalCapabilities(this.options.live);
    if (
      !this.options.snapshot
      && !this.options.mutation
      && liveCapabilities?.editor.canonicalTimelineMode === "canonical-write"
      && this.options.live?.apply
      && this.options.live.restore
    ) {
      await this.options.live.restore(snapshot, expectedRevision);
      return;
    }
    if (this.options.snapshot) {
      await this.options.snapshot.restore(snapshot, expectedRevision);
      return;
    }
    throw new Error("CAPABILITY_UNAVAILABLE: Final Cut session has no mutation provider");
  }

  public async listAssets(query?: AssetSearchQuery): Promise<EditorAsset[]> {
    const provider = this.options.assets ?? this.options.snapshot;
    if (!provider?.listAssets) throw new Error("CAPABILITY_UNAVAILABLE: Final Cut assets");
    return provider.listAssets(query);
  }

  public async listMedia(query?: MediaSearchQuery): Promise<MediaContext[]> {
    if (this.options.media?.listMedia) return this.options.media.listMedia(query);
    if (this.options.snapshot?.readProject) {
      const project = await this.options.snapshot.readProject();
      const normalized = query?.query?.trim().toLowerCase();
      return project.media
        .filter((media) => !query?.mediaKind || media.mediaKind === query.mediaKind)
        .filter((media) => !normalized
          || media.mediaId.toLowerCase().includes(normalized)
          || media.source.toLowerCase().includes(normalized));
    }
    throw new Error("CAPABILITY_UNAVAILABLE: Final Cut media discovery");
  }

  public async listProjects(): Promise<ProjectCatalog> {
    if (this.options.snapshot?.listProjects) return this.options.snapshot.listProjects();
    if (this.options.backgroundCatalog) return this.readBackgroundCatalog(this.options.backgroundCatalog);
    const live = this.options.live;
    const capabilities = await optionalCapabilities(live, { probeCanonicalSnapshot: false });
    if (!this.options.snapshot && live?.listProjects && capabilities?.editor.projectCatalogRead) {
      const before = await optionalLiveState(live);
      const catalog = await live.listProjects();
      validateProjectCatalog(catalog);
      if (catalog.provenance || capabilities.editor.canonicalTimelineMode !== "metadata-only") return catalog;
      const after = await optionalLiveState(live);
      const identity = await optionalIdentity(live);
      const selectionMode = projectSelectionMode(capabilities.editor);
      const selectionAvailable = Boolean(
        live.selectProject
        && capabilities.editor.projectSelection
        && selectionMode !== "unavailable",
      );
      return reconcileProjectCatalog(catalog, {
        ...(before && after ? { before, after } : {}),
        provenance: {
          catalog: {
            source: "live-socket-catalog",
            backend: identity?.backend ?? "final-cut-live",
            guarantee: "observed",
          },
          ...(before && after ? {
            live: {
              source: "live-socket",
              backend: identity?.backend ?? "final-cut-live",
              guarantee: "observed" as const,
            },
          } : {}),
          selection: {
            available: selectionAvailable,
            mode: selectionAvailable ? selectionMode : "unavailable",
            ...(!selectionAvailable ? {
              unavailableReason: "project selection is not exposed by the live provider",
            } : {}),
          },
        },
      });
    }
    throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project catalog");
  }

  private async readBackgroundCatalog(
    provider: NonNullable<FinalCutSessionOptions["backgroundCatalog"]>,
  ): Promise<ProjectCatalog> {
    const before = await optionalLiveState(this.options.live);
    const catalog = await provider.listProjects();
    validateProjectCatalog(catalog);
    const after = await optionalLiveState(this.options.live);
    const identity = before && after ? await optionalIdentity(this.options.live) : undefined;
    const selectionProvider = this.options.snapshot ?? this.options.live;
    const selectionCapabilities = await optionalCapabilities(selectionProvider, { probeCanonicalSnapshot: false });
    const selectionMode = selectionCapabilities
      ? projectSelectionMode(selectionCapabilities.editor)
      : "unavailable";
    const selectionAvailable = Boolean(
      selectionProvider?.selectProject
      && selectionCapabilities?.editor.projectSelection
      && selectionMode !== "unavailable",
    );
    return reconcileProjectCatalog(catalog, {
      ...(before && after ? { before, after } : {}),
      provenance: {
        catalog: {
          source: "background-library",
          backend: provider.backend ?? "final-cut-background-library",
          guarantee: "observed",
        },
        ...(identity ? {
          live: {
            source: "live-socket",
            backend: identity.backend,
            guarantee: "observed" as const,
          },
        } : {}),
        selection: {
          available: selectionAvailable,
          mode: selectionAvailable ? selectionMode : "unavailable",
          ...(!selectionAvailable ? {
            unavailableReason: "project selection is not exposed by the background provider",
          } : {}),
        },
      },
    });
  }

  public async selectProject(selection: ProjectSelection): Promise<ProjectSelectionResult> {
    if (this.options.snapshot?.selectProject) return this.options.snapshot.selectProject(selection);
    if (!this.options.snapshot && this.options.live?.selectProject && (await optionalProjectSelectionCapability(this.options.live))) {
      return this.options.live.selectProject(selection);
    }
    throw new Error("CAPABILITY_UNAVAILABLE: Final Cut project selection");
  }

  public async readLiveState(): Promise<EditorLiveState> {
    if (!this.options.live) throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut editor state");
    return this.options.live.readLiveState();
  }

  public async liveChangesSince(revision: ContextRevision, waitMs = 0): Promise<EditorChange[]> {
    if (!this.options.live) throw new Error("CAPABILITY_UNAVAILABLE: live Final Cut editor state");
    return this.options.live.liveChangesSince(revision, waitMs);
  }

  private pureLiveProvider(): NonNullable<FinalCutSessionOptions["live"]> | undefined {
    if (
      !this.options.live
      || this.options.snapshot
      || this.options.mutation
      || this.options.assets
      || this.options.media
      || this.options.backgroundCatalog
    ) {
      return undefined;
    }
    return this.options.live;
  }

  private async routedTransactionProvider(): Promise<Partial<Pick<EditorPort, "previewTransaction" | "applyTransaction" | "takeTransactionRevision">> | undefined> {
    if (this.options.snapshot && this.options.mutation) return this.options.mutation;
    const liveCapabilities = await optionalCapabilities(this.options.live);
    const liveMutation = Boolean(
      liveCapabilities?.editor.canonicalTimelineMode === "canonical-write"
      && this.options.live?.apply
      && this.options.live.restore,
    );
    if (liveMutation && this.options.live) return this.options.live;
    return this.options.snapshot;
  }
}

async function optionalCapabilities(
  live: Pick<EditorPort, "getCapabilities"> | undefined,
  options: CapabilityInspectionOptions = {},
): Promise<RuntimeCapabilities | undefined> {
  if (!live) return undefined;
  try {
    return withCanonicalTimelineMode(await live.getCapabilities(options));
  } catch {
    return undefined;
  }
}

async function optionalLiveState(
  live: FinalCutSessionOptions["live"],
): Promise<EditorLiveState | undefined> {
  try {
    return live ? await live.readLiveState() : undefined;
  } catch {
    return undefined;
  }
}

async function optionalIdentity(
  live: FinalCutSessionOptions["live"],
): Promise<EditorIdentity | undefined> {
  try {
    return live ? await live.getIdentity() : undefined;
  } catch {
    return undefined;
  }
}

async function optionalProjectSelectionCapability(
  live: FinalCutSessionOptions["live"],
): Promise<boolean> {
  try {
    return Boolean((await live?.getCapabilities({ probeCanonicalSnapshot: false }))?.editor.projectSelection);
  } catch {
    return false;
  }
}
