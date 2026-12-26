import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SingleUseDelivery, type DeliveryPorts } from "../../../adapters/final-cut/typescript/src/single-use-delivery.js";

export const xml = "<fcpxml/>";
export const binding = {
  jobId: "job-1", operationId: "operation-1", generation: 1,
  publishFingerprint: "a".repeat(64), searchFingerprint: "b".repeat(64),
  enforcementEpoch: "epoch-1", mcpBuild: "mcp-1", extensionBuild: "extension-1", editorBuild: "editor-1", manifestDigest: "f".repeat(64),
  xmlDigest: createHash("sha256").update(xml).digest("hex"), mediaDigests: ["c".repeat(64)],
  destinationUrl: "file:///synthetic/new.fcpbundle", parentIdentity: "parent-1",
  event: "event-1", project: "project-1", focusChanges: ["activate"], readbackScope: ["export"],
  expiresAt: 2000000000000,
};
export const attemptId = "attempt-1";
export function fixture(root: string, overrides: Partial<DeliveryPorts> = {}) {
  return new SingleUseDelivery(root, {
    preflight: async () => xml,
    validate: () => ({ binding, eligible: true, controlledThroughCreation: true }),
    open: async () => {
      appendFileSync(join(root, "opens"), "1");
      return "acknowledged";
    },
    readbackAuthority: () => ({ binding, eligible: true }),
    observe: async () => ({ binding, attemptId, independentlyVerified: true }),
    ...overrides,
  });
}
export function ready(root: string) {
  const delivery = fixture(root);
  delivery.prepare(binding, attemptId);
  return delivery.approve(binding, attemptId);
}

export const uncertain = {
  jobId: binding.jobId, operationId: binding.operationId, attemptId,
  phase: "dispatch-claimed", dispatchCertainty: "unknown", acknowledgment: "unknown",
  verification: "unavailable", retryScope: "observation-only", nextAction: "inspect",
  missingEvidence: ["receiver-terminal-quiescence", "independent-target-outcome", "legacy-writer-exclusion"],
};
