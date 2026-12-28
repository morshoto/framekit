import { readinessGuidance } from "./tools/delivery-guidance.js";
import { inspectFreshLibraryDestination } from "@framekit/final-cut";
import type { BuildAlignmentReport } from "./build-alignment.js";
import type { McpServerOptions } from "./server.js";
import { step, type Gate, type localCapabilities } from "./workflow-capabilities.js";

const gate = (value?: boolean): Gate => value === true ? "ready" : value === false ? "blocked" : "unknown";

const actions = {
  retainedOperation: "Inspect editor.native.recovery.evidence.inspect and request operator review before any live probe. Do not retry or release.",
  console: "Confirm the macOS console is unlocked before inspecting Final Cut.",
  nativeWrites: "Use a headed server with FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1 after authorization, or continue headless editing.",
  liveProvider: "Configure the live Final Cut publisher and connect the Workflow Extension.",
  loadedBuild: "Load the matching Workflow Extension, restart Final Cut Pro and check the loaded commit again.",
  targetBinding: "Configure native library binding and headed XML readback.",
  destination: "Provide a new absolute .fcpbundle targetLibraryPath under an existing writable directory.",
  automation: "Check Automation access for the MCP host to Final Cut Pro and System Events in System Settings.",
  accessibility: "Check Accessibility access for the MCP host in System Settings.",
  catalog: "Check that Final Cut can report its library catalog through Automation.",
  baseline: "Check the live project and sequence or confirm an explicitly empty session in the Workflow Extension.",
};

export async function recoveryBlocked(options: McpServerOptions): Promise<boolean> {
  try {
    await options.canonicalRecovery?.assertClear();
    return false;
  } catch {
    return true;
  }
}

type Host = Awaited<ReturnType<NonNullable<McpServerOptions["inspectHost"]>>>;

export async function inspectHandoffHost(options: McpServerOptions, approved?: boolean, path?: string) {
  const result = await inspectOrLaunch(options, approved, path);
  if (!result.host || result.consoleState !== "unlocked") return result;
  if (await recoveryBlocked(options)) return { retained: true };
  const consoleState = await options.inspectConsole?.().catch(() => "unknown" as const);
  return consoleState === "unlocked" ? result : { consoleState };
}

async function inspectOrLaunch(options: McpServerOptions, approved?: boolean, path?: string) {
  const consoleStatus = () => options.inspectConsole?.().catch(() => "unknown" as const);
  const inspect = () => options.inspectHost?.().catch(() => "unknown" as const);
  const consoleState = await consoleStatus();
  if (consoleState !== "unlocked") return { consoleState };
  const host = await inspect();
  if (host === "running") return { consoleState, host, launch: "already-running" as const };
  if (host !== "stopped" || !approved || !options.launchHost
    || await inspectFreshLibraryDestination(path) !== "ready") return { consoleState, host };

  if (await recoveryBlocked(options)) return { retained: true };
  const beforeLaunch = await consoleStatus();
  if (beforeLaunch !== "unlocked") return { consoleState: beforeLaunch };
  const launched = await options.launchHost().then(() => true, () => false);
  if (await recoveryBlocked(options)) return { retained: true };
  const afterLaunch = await consoleStatus();
  if (afterLaunch !== "unlocked") return { consoleState: afterLaunch };
  const current = launched ? await inspect() : "unknown";
  return { consoleState: afterLaunch, host: current, launch: current === "running" ? "requested-running" as const : "unconfirmed" as const };
}

const hostActions = {
  appStopped: "Ask for launch approval, then call connection.status with confirmLaunch=true and the same fresh project operation and destination.",
  hostUnknown: "Check the Final Cut Pro installation and running state before continuing.",
  extensionUnavailable: "Open the Workflow Extension in running Final Cut Pro and repeat readiness.",
};

export async function freshProjectReadiness(
  options: McpServerOptions,
  retained: boolean,
  buildAlignment: BuildAlignmentReport,
  path: string | undefined,
  consoleState: "locked" | "unlocked" | "unknown" | undefined,
  native: Record<string, { available: boolean }> | undefined,
  local: Awaited<ReturnType<typeof localCapabilities>>,
  host?: Host,
  bridgeAvailable?: boolean,
  launch?: "already-running" | "requested-running" | "unconfirmed",
) {
  const publisher = options.projectPublisher;
  const configured = publisher?.inspectReadiness?.();
  const missing = (code: string) => configured?.reasons.some(reason => reason.code === code);
  const checks: Record<keyof typeof actions, Gate | "active" | "empty"> = {
    retainedOperation: retained ? "blocked" : gate(options.canonicalRecovery ? true : undefined),
    console: gate(consoleState === "locked" ? false : consoleState === "unlocked" ? true : undefined),
    nativeWrites: gate(options.processMode === "headed" && !!configured && !missing("FINAL_CUT_PUBLISH_DISABLED")),
    liveProvider: gate(!!configured && !missing("FINAL_CUT_PUBLISH_VERIFICATION_UNAVAILABLE")),
    loadedBuild: buildAlignment.status === "missing" ? "unknown" : gate(buildAlignment.status === "matched"),
    targetBinding: gate(!!configured?.targetBindingAvailable && !missing("FINAL_CUT_PUBLISH_READBACK_UNAVAILABLE")),
    destination: await inspectFreshLibraryDestination(path),
    automation: "unknown",
    accessibility: "unknown",
    catalog: "unknown",
    baseline: "unknown",
  };
  if (checks.console === "ready" && configured?.available && checks.retainedOperation === "ready" && checks.loadedBuild === "ready"
    && checks.nativeWrites === "ready" && checks.targetBinding === "ready") {
    const evidence = await publisher?.inspectFreshProject?.().catch(() => undefined);
    checks.automation = gate(evidence?.automation);
    checks.accessibility = gate(evidence?.accessibility);
    checks.catalog = gate(evidence?.catalog);
    checks.baseline = evidence?.baseline ?? "unknown";
  }
  const edits = ["selectionWrite", "bladeAtPlayhead", "deleteRange", "trimToDuration", "mediaAppend", "mediaInsert",
    "titlePlacement", "transitionPlacement", "pictureInPicture", "masking"];
  const supportsEdit = !!options.nativeEditor && !!native && edits.some(key => native[key]?.available);
  let editProbe: Gate = "unknown";
  if (supportsEdit && checks.baseline === "active" && checks.automation === "ready" && checks.accessibility === "ready") {
    const context = await options.nativeEditor?.inspect().catch(() => undefined);
    if (context?.readiness?.state === "ready" && context.available) editProbe = "ready";
    else if (context?.readiness?.state === "unavailable") editProbe = "blocked";
  }
  return {
    ...summarizeReadiness(checks, local, {
      hostProblem: host === "stopped" ? "appStopped" : host === "unknown" ? "hostUnknown"
        : host === "running" && !bridgeAvailable ? "extensionUnavailable" : undefined,
      editor: !!options.nativeEditor && (!native || supportsEdit),
      editProbe,
      recovery: !!options.canonicalRecovery?.inspectNativeRecoveryEvidence,
      jobInspection: jobCapability(publisher?.loadPublishJob ? "unspecified" : "unavailable"),
    }),
    ...(host && { host }),
    ...(launch ? { launch } : {}),
    buildAlignment,
    requiresPreparedArtifact: ["artifactDigest", "sourceTransactionId", "sourceMediaDigests", "targetLibraryUid"],
  };
}

export function summarizeReadiness(
  checks: Record<keyof typeof actions, Gate | "active" | "empty">,
  local: Awaited<ReturnType<typeof localCapabilities>>,
  evidence: { hostProblem?: keyof typeof hostActions; editor: boolean; editProbe: Gate; recovery: boolean; jobInspection: ReturnType<typeof step> },
) {
  const keys = Object.keys(actions) as Array<keyof typeof actions>;
  const reasons: { code: string; status: string; message: string }[] = keys.filter(key => checks[key] === "blocked" || checks[key] === "unknown")
    .map(key => ({ code: key, status: checks[key], message: actions[key] }));
  if (evidence.hostProblem === "appStopped" && checks.destination !== "ready") {
    const destination = reasons.findIndex(reason => reason.code === "destination");
    reasons.unshift(...reasons.splice(destination, 1));
  } else if (evidence.hostProblem) reasons.unshift({
    code: evidence.hostProblem, status: evidence.hostProblem === "hostUnknown" ? "unknown" : "blocked",
    message: hostActions[evidence.hostProblem],
  });
  const blocker = reasons.find(reason => reason.status === "blocked");
  const status: Gate = blocker ? "blocked" : reasons.length ? "unknown" : "ready";
  const nextAction = (blocker ?? reasons[0])?.message ?? "Prepare the approved artifact and review the publish preview before confirmation.";
  const editingGates = [...Object.keys(hostActions), "retainedOperation", "console", "nativeWrites", "loadedBuild", "automation", "accessibility", "baseline"];
  const editingReasons = reasons.filter(reason => editingGates.includes(reason.code));
  const editingBlock = editingReasons.find(reason => reason.status === "blocked");
  const nativeEditing = editingBlock ? step("blocked", editingBlock.code, editingBlock.message)
    : !evidence.editor
      ? step("blocked", "nativeEditorUnavailable", "Configure a headed editor with a supported edit.")
    : checks.baseline === "empty" ? step("blocked", "emptySession", "Open a project and select a sequence.")
    : editingReasons[0] ? step("unknown", editingReasons[0].code, editingReasons[0].message)
    : evidence.editProbe !== "ready" ? step(evidence.editProbe, "nativeContextUnavailable", "Check focus, permissions and selection with editor.native.inspect.")
    : step("ready", "activeSequence", "Check editing.route for the specific edit and review its preview.");
  return {
    workflowCapabilities: { advisory: true, operations: {
      ...local,
      import: step(status, (blocker ?? reasons[0])?.code ?? "freshProjectEligible", nextAction),
      nativeEditing,
      recoveryInspection: evidence.recovery
        ? step("ready", "passiveEvidence", "Use editor.native.recovery.evidence.inspect.")
        : step("blocked", "recoveryUnavailable", "Configure the canonical recovery provider."),
      jobInspection: evidence.jobInspection,
    } },
    operation: "createFreshProject",
    status, checks, reasons, nextAction,
    ...(reasons.length ? { deliveryGuidance: readinessGuidance(checks.retainedOperation === "blocked") } : {}),
  };
}

export function passiveWorkflow(options: McpServerOptions, retained: boolean, known: boolean,
  local: Awaited<ReturnType<typeof localCapabilities>>) {
  const checks = Object.fromEntries(Object.keys(actions).map(key => [key, "unknown"])) as Parameters<typeof summarizeReadiness>[0];
  if (retained) checks.retainedOperation = "blocked";
  const { workflowCapabilities } = summarizeReadiness(checks, local, {
    editor: !!options.nativeEditor, editProbe: "unknown",
    recovery: !!options.canonicalRecovery?.inspectNativeRecoveryEvidence,
    jobInspection: jobCapability(known ? "cached" : "uncached"),
  });
  workflowCapabilities.operations.import = step("blocked", "existingJob", "Inspect the original job before any import.");
  return workflowCapabilities;
}

export function jobCapability(evidence: "unavailable" | "unspecified" | "cached" | "uncached") {
  switch (evidence) {
    case "unavailable": return step("blocked", "publisherUnavailable", "Configure a publisher with passive job status.");
    case "unspecified": return step("unknown", "jobIdRequired", "Use artifact.publish.status with the existing jobId.");
    case "cached": return step("ready", "knownJob", "Read artifact.publish.status without retrying dispatch.");
    case "uncached": return step("unknown", "jobNotCached", "Check artifact.publish.status with the original jobId.");
  }
}
