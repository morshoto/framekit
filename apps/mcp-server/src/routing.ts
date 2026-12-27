import type {
  CapabilityDescriptor,
  CapabilityFamilies,
  CapabilityGuarantee,
  EditorIdentity,
  RuntimeCapabilities,
} from "@framekit/runtime";

export type EditingRouteOperation =
  | "project.list"
  | "project.select"
  | "project.inspect"
  | "timeline.inspect"
  | "editor.live.inspect"
  | "timeline.edit"
  | "timeline.mask.add"
  | "editor.native.edit"
  | "editor.native.picture-in-picture"
  | "artifact.edit"
  | "timeline.publish.new-project"
  | "timeline.export";

export type EditingRouteFallback = "none" | "external-renderer";
export type CapabilityUnavailableCategory = "background-api" | "canonical-snapshot" | "native-ui";

export const HEADLESS_TIMELINE_EDIT_TYPES = [
  "insert-occurrence",
  "rename-occurrence",
  "trim-occurrence",
  "move-occurrence",
  "split-occurrence",
  "set-gain",
  "set-transform",
  "set-brand-kit",
  "add-brand-logo",
  "remove-occurrence",
  "add-marker",
  "add-title",
  "remove-title",
  "add-transition",
  "remove-transition",
] as const;

export const EDITING_ROUTE_EDIT_TYPES = [
  ...HEADLESS_TIMELINE_EDIT_TYPES,
  "rename-clip",
  "trim-clip",
  "reduce-noise",
  "set-color-correction",
  "ripple-delete",
] as const;

export type EditingRouteEditType = (typeof EDITING_ROUTE_EDIT_TYPES)[number];

export interface EditingRouteRequest {
  operation: EditingRouteOperation;
  fallback?: EditingRouteFallback;
  /** Select the headless SSoT or explicitly opt into a headed editor path. */
  path?: "headless" | "headed";
  /** Identify the concrete timeline edit for capability-granular headless routing. */
  editType?: EditingRouteEditType;
}

export interface EditorRoutingContext {
  connection: {
    state: string;
    lastError?: { code: string; message: string };
  };
  editor?: {
    identity: EditorIdentity;
    capabilities: RuntimeCapabilities;
  };
  native?: Record<string, boolean>;
  nativeReadiness?: NativeRoutingReadiness;
  headless?: {
    available: boolean;
    backend: string;
    guarantee: CapabilityGuarantee;
    supportedOperations: string[];
  };
}

export interface NativeRoutingReadiness {
  state: "ready" | "unavailable" | "timeout" | "cancelled" | "stale";
  nextAction: "none" | "retry" | "queue" | "unavailable";
  retryable: boolean;
  firstMissing?: string;
  frontmost: boolean;
  timelineFocus: boolean;
  selectedTarget: boolean;
  targetKind?: "selected-clip" | "browser-media" | "playhead" | "unknown" | "none";
  targetBound?: boolean;
  overlay: "clear" | "blocked" | "unknown";
  permission: "granted" | "required" | "unknown";
  guidance: string;
  undo: "available" | "unavailable" | "unknown";
}

export interface EditingRouteProvider {
  backend: string;
  guarantee: CapabilityGuarantee;
}

export interface EditingRouteReason {
  code:
    | "EDITOR_SELECTED"
    | "EDITOR_UNAVAILABLE"
    | "CAPABILITY_UNAVAILABLE"
    | "EXTERNAL_FALLBACK_SELECTED"
    | "HEADLESS_SELECTED"
    | "HEADLESS_UNAVAILABLE";
  message: string;
  connectionState: string;
  cause?: {
    code: string;
    message: string;
  };
  unavailable?: {
    category: CapabilityUnavailableCategory;
    capability: string;
    backend: string;
    guarantee: CapabilityGuarantee;
    message: string;
  };
}

export interface EditingRoute {
  operation: EditingRouteOperation;
  status: "editor-selected" | "headless-selected" | "external-fallback-selected" | "unavailable";
  selectedPath: "editor" | "headless" | "artifact" | "background" | "native" | "external-renderer" | "none";
  requiredCapabilities: string[];
  missingCapabilities: string[];
  provider?: EditingRouteProvider;
  readiness?: Pick<NativeRoutingReadiness, "state" | "nextAction" | "retryable" | "firstMissing" | "targetKind" | "targetBound" | "guidance">;
  editor?: EditorIdentity;
  workflow: string[];
  reason: EditingRouteReason;
}

export const EDITOR_FIRST_WORKFLOW = [
  "connection.status",
  "editor.inspect",
  "project.inspect",
  "editing.route",
  "editing.intent.resolve",
  "timeline.edit.preview",
  "timeline.edit.execute",
  "context.inspect",
  "edit.diff",
  "edit.verify",
];

export const HEADLESS_FIRST_WORKFLOW = [
  "connection.status",
  "editing.route",
  "headless.project.open",
  "headless.edit.approved-preview",
  "headless.edit.approved-execute",
  "headless.project.inspect",
];

export const BACKGROUND_LIBRARY_WORKFLOW = [
  "connection.status",
  "editor.inspect",
  "editing.route",
  "project.list",
  "editor.live.inspect",
];

export const BACKGROUND_ARTIFACT_WORKFLOW = [
  "connection.status",
  "editor.inspect",
  "artifact.inspect",
  "project.inspect",
  "editing.route",
  "artifact.edit.preview",
  "artifact.edit.execute",
  "artifact.edit.diff",
  "artifact.edit.verify",
  "artifact.edit.undo",
];

const deliveryInstructions = "For new delivery requests call connection.delivery before connecting. Pass destination and projectDestination when specified. Ask only on choiceRequired. Use change for the selection and remember only on request. A blocked editor stays selected. Preferences never authorize launch, focus or import.";

export const EDITOR_FIRST_MCP_INSTRUCTIONS = [
  "Framekit uses an editor-first workflow for every editing request.",
  deliveryInstructions,
  "1. Call connection.status to establish whether the expected editor is connected.",
  "2. Call editor.inspect to read the selected editor identity and capabilities.",
  "3. Inspect the active project with project.inspect before selecting an editing path.",
  "4. Call editing.route and use only a path whose required capabilities are advertised.",
  "5. Resolve intent when needed, then preview before execute; never mutate on an unavailable capability.",
  "6. Observe the result, then use edit.diff and edit.verify to confirm the change.",
  "Background project and live metadata may use project.list and editor.live.inspect without canonical timeline proof.",
  "For repeated agent readback, use the bound session or complete fast observation; force canonical resync for initial binding, stale/conflicted state, incomplete evidence, explicit canonical inspection, and final verification.",
  "For an explicit FCPXML artifact, select artifact.edit; its background workflow uses artifact.inspect, artifact.edit.preview, artifact.edit.execute, artifact.edit.diff, artifact.edit.verify, and artifact.edit.undo, and never claims to change the open Final Cut timeline.",
  "An external renderer is never an implicit substitute for a connected editor. Select fallback: external-renderer explicitly and report the structured reason returned by editing.route.",
].join("\n");

export const HEADLESS_FIRST_MCP_INSTRUCTIONS = [
  "Framekit uses the headless Framekit-owned project as the default editing path.",
  'When a client supplies named bindings for entire inputs, copy each binding as the complete argument value. For example, preserve "expectedRevision":"@expectedRevision" without wrapping it in an object. Never invent nested fields. The client must resolve bindings before MCP validation. Otherwise provide full JSON values.',
  deliveryInstructions,
  "For guided edits review delivery.outputs, target, activation and verification before approval. Follow next. Use delivery.readinessCheck for a fresh request only. Keep the resulting resume and jobId. A manual package is assisted and unverified. Never switch routes after possible dispatch.",
  "For a Final Cut destination, check editor.native.handoff.readiness first on a headed server. For an existing job pass the saved preview resume alone before connecting. Historical evidence does not show the current target. If missing or uncertain inspect the same job and stop. Only new requests use operation=createFreshProject with targetLibraryPath. Report blockers before offering local output. A ready connection alone does not prove delivery.",
  "For authorized project footage use headless.media.search. For a new guided cut pass guided.sources with projectId, expectedRevision and queries (one confirmed media ID per video). Follow next.action on missing, ambiguous, stale or inaccessible media. Ask before indexing new files. Never widen scope or connect to Final Cut for project discovery.",
  "Use editor.native.media.search only for explicit live Browser identity requests after native gates pass. A project media ID cannot replace a live handle.",
  "Guided previews analyze registered footage first. Treat filename and whole-clip suggestions as unverified. For missing actions use rough-cut.plan with projectId and frameReview. Follow nextCursor as cursor, inspect partial coverage and resample gaps with targetSeconds. Submit observation only for exact issued frame bounds. Preview reviewProposal separately. Follow storyboard.nextCursor as storyboardCursor before requesting approval.",
  "For a narrated rough cut, create or open a headless project, then use headless.media.register, media.understand, rough-cut.plan and headless.rough-cut.preview. Review shots and outputs before explicit approval for headless.rough-cut.execute. MP4 and optional FCPXML are local files.",
  "For awaiting-user, ask for Save only on the matching reviewed panel. Never reopen XML. With separate readback approval and nextAction=confirm-verification, verify the same job in this session. Report assisted runs separately.",
  "Native import requires separate approval of artifact.publish.preview before artifact.publish.execute. Inspect artifact.publish.status with the same jobId. Require verified status and matching target readback. Never repeat an uncertain import.",
  "1. Call connection.status only for diagnostics; Final Cut availability is not required for headless editing.",
  "2. For Timeline IR edits call editing.route with operation timeline.edit, path headless and a concrete editType. Stop if unavailable.",
  "3. Use headless.project.open or headless.project.inspect. Review headless.edit.approved-preview, get explicit approval, then pass its single-use token to headless.edit.approved-execute.",
  "4. Always follow headless.edit.approved-execute with headless.project.inspect. A success response alone cannot verify a write. Never execute the same token again.",
  "5. Reopen and inspect the exact project revision before rendering; independently verify the render result.",
  "6. Headed/native execution requires an explicit path: headed selection and the native operation tools; it is never an implicit fallback.",
  "For registered media use projectId with speech.analyze or media.understand, then headless.analysis.pin. Use headless.decision.plan after placing an occurrence and accepting a brief.",
  "Use headless.edit.undo only for the matching prior edit. Saved-revision readback by digest is a JavaScript API outside MCP.",
  "An unavailable headless capability returns structured evidence and does not launch or activate Final Cut.",
  "An external renderer is never an implicit substitute. Select fallback: external-renderer explicitly and report the structured reason.",
].join("\n");

type Requirement = {
  name: string;
  label: string;
  category: CapabilityUnavailableCategory;
  satisfied: (context: EditorRoutingContext) => boolean;
  descriptor: (context: EditorRoutingContext) => CapabilityDescriptor | undefined;
};

const operationRequirements: Record<EditingRouteOperation, Requirement[]> = {
  "project.list": [backgroundLibraryRequirement()],
  "project.select": [editorRequirement("projectSelection", "native-ui")],
  "project.inspect": [canonicalRequirement()],
  "timeline.inspect": [canonicalRequirement()],
  "editor.live.inspect": [observationRequirement("timeline")],
  "timeline.edit": [
    editorRequirement("projectRead"),
    editorRequirement("timelineSnapshotRead"),
    editorArtifactWriteRequirement(),
    editorRequirement("readAfterWrite"),
    editorRequirement("rollback"),
  ],
  "timeline.mask.add": [
    editorRequirement("projectRead"),
    editorRequirement("timelineSnapshotRead"),
    editorRequirement("timelineWrite"),
    editorRequirement("readAfterWrite"),
    editorRequirement("rollback"),
    editorRequirement("masking"),
  ],
  "editor.native.edit": [
    nativeRequirement("selectionEdit"),
    nativeRequirement("timelineFocus"),
    nativeRequirement("undo"),
  ],
  "editor.native.picture-in-picture": [
    nativeRequirement("pictureInPicture"),
    nativeRequirement("mediaSelection"),
    nativeRequirement("timelineOccurrenceLocate"),
    nativeRequirement("timelineFocus"),
    nativeRequirement("undo"),
  ],
  "artifact.edit": [
    editorRequirement("projectRead"),
    editorRequirement("timelineSnapshotRead"),
    editorRequirement("timelineArtifactWrite"),
    editorRequirement("readAfterWrite"),
    editorRequirement("rollback"),
  ],
  "timeline.publish.new-project": [
    {
      name: "editor.artifactPublish",
      label: "editor.artifactPublish",
      category: "native-ui",
      satisfied: (context) => Boolean(
        context.editor?.capabilities.editor.artifactPublish
        || context.editor?.capabilities.editor.timelinePublishNewProject,
      ),
      descriptor: (context) => context.editor?.capabilities.families?.publishing.projectCreation,
    },
  ],
  "timeline.export": [editorRequirement("videoExport", "native-ui")],
};

export function resolveEditingRoute(
  request: EditingRouteRequest,
  context: EditorRoutingContext,
): EditingRoute {
  const requirements = operationRequirements[request.operation];
  const requiredCapabilities = requirements.map((requirement) => requirement.label);
  const missingRequirements = requirements.filter((requirement) => !requirement.satisfied(context));
  const missingCapabilities = missingRequirements.map((requirement) => requirement.label);
  const editor = context.editor?.identity;
  const readiness = routingReadiness(context);
  const headlessDefault = request.operation === "timeline.edit" && context.headless && request.path !== "headed";
  const workflow = request.operation === "timeline.edit" && headlessDefault
    ? HEADLESS_FIRST_WORKFLOW
    : request.operation === "artifact.edit"
    ? BACKGROUND_ARTIFACT_WORKFLOW
    : request.operation === "project.list"
      ? BACKGROUND_LIBRARY_WORKFLOW
      : EDITOR_FIRST_WORKFLOW;

  if (request.fallback === "external-renderer") {
    const cause = externalFallbackCause(context, missingCapabilities);
    return {
      operation: request.operation,
      status: "external-fallback-selected",
      selectedPath: "external-renderer",
      requiredCapabilities,
      missingCapabilities,
      ...(editor ? { editor } : {}),
      ...(readiness ? { readiness } : {}),
      workflow: [...workflow],
      reason: {
        code: "EXTERNAL_FALLBACK_SELECTED",
        message: "The external renderer was selected explicitly; Framekit will not invoke it or bypass the editor silently.",
        connectionState: context.connection.state,
        cause,
      },
    };
  }

  const headlessRequested = request.path === "headless";
  if (headlessRequested || (headlessDefault && request.path !== "headed")) {
    if (context.headless?.available && headlessSupportsRequest(request, context)) {
      return {
        operation: request.operation,
        status: "headless-selected",
        selectedPath: "headless",
        requiredCapabilities: [headlessCapability(request)],
        missingCapabilities: [],
        provider: {
          backend: context.headless.backend,
          guarantee: context.headless.guarantee,
        },
        ...(editor ? { editor } : {}),
        ...(readiness ? { readiness } : {}),
        workflow: [...HEADLESS_FIRST_WORKFLOW],
        reason: {
          code: "HEADLESS_SELECTED",
          message: "The Framekit-owned headless project is the default SSoT path; Final Cut will not be contacted.",
          connectionState: context.connection.state,
        },
      };
    }
    return headlessUnavailableRoute(request, context, editor, readiness, workflow);
  }

  const offlineArtifactEdit = (request.operation === "artifact.edit" || request.operation === "timeline.edit")
    && Boolean(
      context.editor?.capabilities.editor.timelineArtifactWrite
      && (context.editor.capabilities.families?.canonicalDocument.artifactWrite.available ?? true),
    );
  if (context.connection.state !== "ready" && !offlineArtifactEdit && request.operation !== "project.list") {
    return {
      operation: request.operation,
      status: "unavailable",
      selectedPath: "none",
      requiredCapabilities,
      missingCapabilities,
      ...(editor ? { editor } : {}),
      ...(readiness ? { readiness } : {}),
      workflow: [...workflow],
      reason: editorUnavailableReason(context, missingRequirements),
    };
  }

  if (missingRequirements.length > 0 || !context.editor) {
    return {
      operation: request.operation,
      status: "unavailable",
      selectedPath: "none",
      requiredCapabilities,
      missingCapabilities,
      ...(editor ? { editor } : {}),
      ...(readiness ? { readiness } : {}),
      workflow: [...workflow],
      reason: capabilityUnavailableReason(context, missingRequirements, request.operation),
    };
  }

  const provider = selectedProvider(request.operation, context);
  return {
    operation: request.operation,
    status: "editor-selected",
    selectedPath: selectedPath(request.operation, provider),
    requiredCapabilities,
    missingCapabilities: [],
    ...(provider ? { provider } : {}),
    ...(readiness ? { readiness } : {}),
    editor,
    workflow: [...workflow],
    reason: {
      code: "EDITOR_SELECTED",
      message: selectedMessage(request.operation),
      connectionState: context.connection.state,
    },
  };
}

function routingReadiness(
  context: EditorRoutingContext,
): EditingRoute["readiness"] {
  const readiness = context.nativeReadiness;
  if (!readiness) return undefined;
  return {
    state: readiness.state,
    nextAction: readiness.nextAction,
    retryable: readiness.retryable,
    ...(readiness.firstMissing ? { firstMissing: readiness.firstMissing } : {}),
    ...(readiness.targetKind ? { targetKind: readiness.targetKind } : {}),
    ...(readiness.targetBound !== undefined ? { targetBound: readiness.targetBound } : {}),
    guidance: readiness.guidance,
  };
}

function canonicalRequirement(): Requirement {
  return {
    name: "canonicalDocument.read",
    label: "canonicalDocument.read",
    category: "canonical-snapshot",
    satisfied: (context) => {
      const descriptor = context.editor?.capabilities.families?.canonicalDocument.read;
      return descriptor ? descriptor.available : Boolean(
        context.editor?.capabilities.editor.projectRead
        && context.editor.capabilities.editor.timelineSnapshotRead,
      );
    },
    descriptor: (context) => context.editor?.capabilities.families?.canonicalDocument.read,
  };
}

function observationRequirement(operation: keyof CapabilityFamilies["observation"]): Requirement {
  return {
    name: `observation.${operation}`,
    label: `observation.${operation}`,
    category: "background-api",
    satisfied: (context) => {
      const descriptor = context.editor?.capabilities.families?.observation[operation];
      return Boolean(
        context.editor?.capabilities.editor.liveStateRead
        || descriptor?.available && descriptor.guarantee === "observed",
      );
    },
    descriptor: (context) => context.editor?.capabilities.families?.observation[operation],
  };
}

function backgroundLibraryRequirement(): Requirement {
  return {
    name: "observation.library",
    label: "observation.library",
    category: "background-api",
    satisfied: (context) => context.editor?.capabilities.families?.observation.library.available === true,
    descriptor: (context) => context.editor?.capabilities.families?.observation.library,
  };
}

function editorArtifactWriteRequirement(): Requirement {
  return {
    name: "editor.timelineWrite|editor.timelineArtifactWrite",
    label: "editor.timelineWrite|editor.timelineArtifactWrite",
    category: "canonical-snapshot",
    satisfied: (context) => {
      const families = context.editor?.capabilities.families;
      if (families) {
        return families.canonicalDocument.write.available || families.canonicalDocument.artifactWrite.available;
      }
      return Boolean(
        context.editor?.capabilities.editor.timelineWrite
        || context.editor?.capabilities.editor.timelineArtifactWrite,
      );
    },
    descriptor: (context) => {
      const families = context.editor?.capabilities.families;
      if (families?.canonicalDocument.write.available) return families.canonicalDocument.write;
      return families?.canonicalDocument.artifactWrite;
    },
  };
}

function editorRequirement(
  capability: keyof RuntimeCapabilities["editor"],
  category: CapabilityUnavailableCategory = "canonical-snapshot",
): Requirement {
  return {
    name: `editor.${capability}`,
    label: `editor.${capability}`,
    category,
    satisfied: (context) => {
      const descriptor = editorDescriptor(context, capability);
      return descriptor ? descriptor.available : Boolean(context.editor?.capabilities.editor[capability]);
    },
    descriptor: (context) => editorDescriptor(context, capability),
  };
}

function nativeRequirement(capability: string): Requirement {
  return {
    name: `native.${capability}`,
    label: `native.${capability}`,
    category: "native-ui",
    satisfied: (context) => {
      const descriptor = nativeDescriptor(context, capability);
      return descriptor ? descriptor.available : context.native?.[capability] === true;
    },
    descriptor: (context) => nativeDescriptor(context, capability),
  };
}

function editorDescriptor(
  context: EditorRoutingContext,
  capability: keyof RuntimeCapabilities["editor"],
): CapabilityDescriptor | undefined {
  const families = context.editor?.capabilities.families;
  if (!families) return undefined;
  switch (capability) {
    case "projectRead":
    case "timelineSnapshotRead":
      return families.canonicalDocument.read;
    case "timelineWrite":
      return families.canonicalDocument.write;
    case "timelineArtifactWrite":
      return families.canonicalDocument.artifactWrite;
    case "readAfterWrite":
    case "rollback":
      return families.canonicalDocument.write.available
        ? families.canonicalDocument.write
        : families.canonicalDocument.artifactWrite;
    case "videoExport":
      return families.export.timeline;
    case "artifactPublish":
    case "timelinePublishNewProject":
      return families.publishing.projectCreation;
    default:
      return undefined;
  }
}

function nativeDescriptor(
  context: EditorRoutingContext,
  capability: string,
): CapabilityDescriptor | undefined {
  const operation = {
    selectionEdit: "selectionWrite",
    timelineFocus: "timelineFocus",
    undo: "undo",
    pictureInPicture: "pictureInPicture",
    mediaSelection: "mediaSelection",
    timelineOccurrenceLocate: "timelineOccurrenceLocate",
  }[capability] as keyof NonNullable<RuntimeCapabilities["families"]>["native"] | undefined;
  return operation ? context.editor?.capabilities.families?.native[operation] : undefined;
}

function selectedProvider(
  operation: EditingRouteOperation,
  context: EditorRoutingContext,
): EditingRouteProvider | undefined {
  const requirements = operationRequirements[operation];
  const descriptor = operation === "timeline.edit"
    ? requirements.find((requirement) => requirement.name === "editor.timelineWrite|editor.timelineArtifactWrite")?.descriptor(context)
    : requirements[0]?.descriptor(context);
  return descriptor?.available
    ? { backend: descriptor.backend, guarantee: descriptor.guarantee }
    : undefined;
}

function selectedPath(
  operation: EditingRouteOperation,
  provider: EditingRouteProvider | undefined,
): EditingRoute["selectedPath"] {
  if (operation === "artifact.edit") return "artifact";
  if (operation === "project.list" || operation === "editor.live.inspect") {
    return provider?.guarantee === "observed" ? "background" : "editor";
  }
  if (operation.startsWith("editor.native.")) return "native";
  return "editor";
}

function headlessUnavailableRoute(
  request: EditingRouteRequest,
  context: EditorRoutingContext,
  editor: EditorIdentity | undefined,
  readiness: EditingRoute["readiness"],
  workflow: string[],
): EditingRoute {
  const capability = headlessCapability(request);
  return {
    operation: request.operation,
    status: "unavailable",
    selectedPath: "none",
    requiredCapabilities: [capability],
    missingCapabilities: [capability],
    ...(editor ? { editor } : {}),
    ...(readiness ? { readiness } : {}),
    workflow: [...workflow],
    reason: {
      code: "HEADLESS_UNAVAILABLE",
      message: context.headless?.available && request.operation === "timeline.edit" && !request.editType
        ? "Headless timeline.edit needs an editType. Check the specific Timeline IR operation with editing.route before preview."
        : "The requested Framekit headless SSoT capability is unavailable; no headed or native fallback was selected.",
      connectionState: context.connection.state,
      unavailable: {
        category: "background-api",
        capability,
        backend: context.headless?.backend ?? "framekit-headless-project",
        guarantee: context.headless?.guarantee ?? "none",
        message: context.headless
          ? "the configured headless project service does not advertise this operation"
          : "no headless project service is configured",
      },
    },
  };
}

function headlessSupportsRequest(
  request: EditingRouteRequest,
  context: EditorRoutingContext,
): boolean {
  if (!context.headless) return false;
  if (request.operation !== "timeline.edit") {
    return context.headless.supportedOperations.includes(request.operation);
  }
  // A bare timeline.edit request is intentionally not a headless capability:
  // the legacy surface also contains operations that Timeline IR cannot apply.
  const editType = canonicalHeadlessEditType(request.editType);
  return editType !== undefined
    && context.headless.supportedOperations.includes(`timeline.edit:${editType}`);
}

function headlessCapability(request: EditingRouteRequest): string {
  if (request.operation !== "timeline.edit") return `headless.${request.operation}`;
  const editType = canonicalHeadlessEditType(request.editType);
  return request.editType
    ? `headless.timeline.edit.${editType ?? request.editType}`
    : "headless.timeline.edit";
}

function canonicalHeadlessEditType(editType: EditingRouteEditType | undefined): string | undefined {
  if (!editType) return undefined;
  switch (editType) {
    case "rename-clip": return "rename-occurrence";
    case "trim-clip": return "trim-occurrence";
    default:
      return HEADLESS_TIMELINE_EDIT_TYPES.includes(editType as (typeof HEADLESS_TIMELINE_EDIT_TYPES)[number])
        ? editType
        : undefined;
  }
}

function selectedMessage(operation: EditingRouteOperation): string {
  if (operation === "project.list" || operation === "editor.live.inspect") {
    return "The background observation provider satisfies the requested metadata fields; no canonical timeline proof is implied.";
  }
  if (operation === "artifact.edit") {
    return "The managed FCPXML artifact satisfies the required capabilities; continue with its background preview and execute contract without Final Cut UI access.";
  }
  return "The connected editor satisfies the required capabilities; continue with the preview and execute contract.";
}

function unavailableEvidence(
  context: EditorRoutingContext,
  requirements: Requirement[],
): NonNullable<EditingRouteReason["unavailable"]> | undefined {
  const requirement = requirements[0];
  if (!requirement) return undefined;
  const descriptor = requirement.descriptor(context);
  const category = requirement.category;
  return {
    category,
    capability: requirement.name,
    backend: descriptor?.backend ?? context.editor?.identity.backend ?? "unknown",
    guarantee: descriptor?.guarantee ?? "none",
    message: `${categoryMessage(category)}: ${descriptor?.unavailableReason ?? "the required capability is unavailable"}`,
  };
}

function categoryMessage(category: CapabilityUnavailableCategory): string {
  switch (category) {
    case "background-api": return "background API support is unavailable";
    case "canonical-snapshot": return "canonical snapshot support is unavailable";
    case "native-ui": return "native UI access is unavailable";
  }
}

function externalFallbackCause(
  context: EditorRoutingContext,
  missingCapabilities: string[],
): NonNullable<EditingRouteReason["cause"]> {
  if (context.connection.state !== "ready") {
    return context.connection.lastError ?? {
      code: "EDITOR_UNAVAILABLE",
      message: `The expected editor is unavailable while the connection is ${context.connection.state}.`,
    };
  }
  if (missingCapabilities.length > 0 || !context.editor) {
    return {
      code: "CAPABILITY_UNAVAILABLE",
      message: "The connected editor does not advertise every capability required by this operation.",
    };
  }
  return {
    code: "USER_SELECTED_EXTERNAL_FALLBACK",
    message: "The caller explicitly selected the external renderer even though the editor is available.",
  };
}

function editorUnavailableReason(
  context: EditorRoutingContext,
  missingRequirements: Requirement[],
): EditingRouteReason {
  if (context.connection.state !== "ready") {
    return {
      code: "EDITOR_UNAVAILABLE",
      message: `The expected editor is unavailable while the connection is ${context.connection.state}.`,
      connectionState: context.connection.state,
      ...(context.connection.lastError ? { cause: context.connection.lastError } : {}),
      ...(unavailableEvidence(context, missingRequirements) ? { unavailable: unavailableEvidence(context, missingRequirements) } : {}),
    };
  }
  return capabilityUnavailableReason(context, missingRequirements);
}

function capabilityUnavailableReason(
  context: EditorRoutingContext,
  missingRequirements: Requirement[],
  operation?: EditingRouteOperation,
): EditingRouteReason {
  const unavailable = unavailableEvidence(context, missingRequirements);
  return {
    code: "CAPABILITY_UNAVAILABLE",
    message: operation
      ? `The connected editor cannot satisfy ${operation}; no alternate editor path was selected.`
      : "The connected editor does not advertise every capability required by this operation.",
    connectionState: context.connection.state,
    ...(unavailable ? { unavailable } : {}),
  };
}
