import { readinessGuidance } from "./tools/delivery-guidance.js";
import { inspectFreshLibraryDestination } from "@framekit/final-cut";
import type { BuildAlignmentReport } from "./build-alignment.js";
import type { McpServerOptions } from "./server.js";

type Gate = "ready" | "blocked" | "unknown";
const gate = (value?: boolean): Gate => value === true ? "ready" : value === false ? "blocked" : "unknown";

const actions = {
  retainedOperation: "Inspect editor.native.recovery.evidence.inspect and request operator review before any live probe. Do not retry or release.",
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
) {
  const publisher = options.projectPublisher;
  const configured = publisher?.inspectReadiness?.();
  const missing = (code: string) => configured?.reasons.some(reason => reason.code === code);
  const checks: Record<keyof typeof actions, Gate | "active" | "empty"> = {
    retainedOperation: retained ? "blocked" : gate(options.canonicalRecovery ? true : undefined),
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
  return {
    operation: "createFreshProject",
    status: blocker ? "blocked" : reasons.length ? "unknown" : "ready",
    checks, buildAlignment, reasons,
    ...(reasons.length ? { deliveryGuidance: readinessGuidance(retained) } : {}),
    nextAction: (blocker ?? reasons[0])?.message ?? "Prepare the approved artifact and review the publish preview before confirmation.",
    requiresPreparedArtifact: ["artifactDigest", "sourceTransactionId", "sourceMediaDigests", "targetLibraryUid"],
  };
}
