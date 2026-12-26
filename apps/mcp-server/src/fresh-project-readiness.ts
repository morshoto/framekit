import { inspectFreshLibraryDestination } from "@framekit/final-cut";
import type { BuildAlignmentReport } from "./build-alignment.js";
import type { McpServerOptions } from "./server.js";

type Gate = "ready" | "blocked" | "unknown";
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

export async function freshProjectReadiness(
  options: McpServerOptions,
  retained: boolean,
  buildAlignment: BuildAlignmentReport,
  path?: string,
  consoleState?: "locked" | "unlocked" | "unknown",
  native?: Record<string, { available: boolean }>,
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
  if (configured?.available && checks.retainedOperation === "ready" && checks.loadedBuild === "ready"
    && checks.nativeWrites === "ready" && checks.targetBinding === "ready") {
    const evidence = await publisher?.inspectFreshProject?.().catch(() => undefined);
    checks.automation = gate(evidence?.automation);
    checks.accessibility = gate(evidence?.accessibility);
    checks.catalog = gate(evidence?.catalog);
    checks.baseline = evidence?.baseline ?? "unknown";
  }
  const keys = Object.keys(actions) as Array<keyof typeof actions>;
  const reasons = keys.filter(key => checks[key] === "blocked" || checks[key] === "unknown")
    .map(key => ({ code: key, status: checks[key], message: actions[key] }));
  const blocker = reasons.find(reason => reason.status === "blocked");
  const status: Gate = blocker ? "blocked" : reasons.length ? "unknown" : "ready";
  const nextAction = (blocker ?? reasons[0])?.message ?? "Prepare the approved artifact and review the publish preview before confirmation.";
  const editingGates = ["retainedOperation", "console", "nativeWrites", "loadedBuild", "automation", "accessibility", "baseline"];
  const editingReasons = reasons.filter(reason => editingGates.includes(reason.code));
  const editingBlock = editingReasons.find(reason => reason.status === "blocked");
  const edits = ["selectionWrite", "bladeAtPlayhead", "deleteRange", "trimToDuration", "mediaAppend", "mediaInsert",
    "titlePlacement", "transitionPlacement", "pictureInPicture", "masking"];
  const nativeEditing = editingBlock ? step("blocked", editingBlock.code, editingBlock.message)
    : !options.nativeEditor || (native && !edits.some(key => native[key]?.available))
      ? step("blocked", "nativeEditorUnavailable", "Configure a headed editor with a supported edit.")
    : checks.baseline === "empty" ? step("blocked", "emptySession", "Open a project and select a sequence.")
    : editingReasons[0] ? step("unknown", editingReasons[0].code, editingReasons[0].message)
    : step("ready", "activeSequence", "Check editing.route for the specific edit and review its preview.");
  return {
    workflowCapabilities: { advisory: true, operations: {
      import: step(status, (blocker ?? reasons[0])?.code ?? "freshProjectEligible", nextAction),
      nativeEditing,
      recoveryInspection: options.canonicalRecovery?.inspectNativeRecoveryEvidence
        ? step("ready", "passiveEvidence", "Use editor.native.recovery.evidence.inspect.")
        : step("blocked", "recoveryUnavailable", "Configure the canonical recovery provider."),
      jobInspection: publisher?.loadPublishJob
        ? step("unknown", "jobIdRequired", "Use artifact.publish.status with the existing jobId.")
        : step("blocked", "publisherUnavailable", "Configure a publisher with passive job status."),
    } },
    operation: "createFreshProject",
    status,
    checks, buildAlignment, reasons,
    nextAction,
    requiresPreparedArtifact: ["artifactDigest", "sourceTransactionId", "sourceMediaDigests", "targetLibraryUid"],
  };
}


function step(status: Gate, reason: string, nextAction: string) {
  return { status, reason, nextAction };
}
