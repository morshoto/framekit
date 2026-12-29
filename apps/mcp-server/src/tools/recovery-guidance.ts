import { failedObservationTrace } from "./frame-review-guidance.js";
import { deliveryFailure, withDelivery } from "./delivery-guidance.js";
import type { CallToolResult } from "@modelcontextprotocol/server";

interface RecoveryGuidance {
  outcome: "input-rejected" | "stale-context" | "unavailable" | "committed-unconfirmed" | "uncertain" | "read-failed";
  retry: "after-correction" | "after-reinspection" | "read-only" | "never";
  nextReadOnlyTool?: string;
  requiresFreshApproval: boolean;
}

const dispatchPossible = new WeakSet<Error>();
const retainedReservations = new WeakSet<object>();
const originalErrors = new WeakMap<CallToolResult, Error>();

export function recoverOriginalToolError(result: CallToolResult | undefined): Error | undefined {
  return result && originalErrors.get(result);
}

export function recordPossibleNativeDispatch(cause: unknown): Error {
  const error = cause instanceof Error ? cause : new Error(String(cause), { cause });
  dispatchPossible.add(error);
  return error;
}

export function recordRetainedNativeReservation(value: unknown): void {
  if (value && typeof value === "object") retainedReservations.add(value);
}

export function withNativeReservationGuidance<T extends CallToolResult>(result: T, source: unknown): T {
  const retained = source && typeof source === "object" && (retainedReservations.has(source)
    || (source instanceof Error && dispatchPossible.has(source)));
  if (!retained) return result;
  return { ...result, _meta: { ...result._meta, "framekit/recovery": nativeUncertain(true) } };
}

function observesMutationOutcome(tool: string): boolean {
  return tool.startsWith("headless.decision.approved-execute-")
    || (tool.startsWith("editor.native.") && /\.(?:execute|edit|undo)$/.test(tool));
}

const headlessAnalysisTools = new Set(["speech.analyze", "audio.analyze", "media.understand"]);
const directWriteTools = new Set([
  "artifact.edit", "editor.timeline.edit", "timeline.edit", "music.add", "editor.native.edit",
  "editor.native.media.import", "editor.native.media.select", "editor.native.media.target",
  "editor.native.operation.retry", "editor.native.operation.cancel",
]);

function inspection(tool: string): string {
  if (tool.startsWith("headless.")) return "headless.project.inspect";
  if (tool.startsWith("session.")) return "session.inspect";
  if (tool.startsWith("artifact.")) return "artifact.inspect";
  return "project.inspect";
}

function nativeUncertain(reservation: boolean): RecoveryGuidance {
  return {
    outcome: "uncertain", retry: "never",
    nextReadOnlyTool: reservation ? "editor.native.recovery.inspect" : "editor.inspect",
    requiresFreshApproval: true,
  };
}

function guidance(tool: string, code: unknown, data?: Record<string, unknown>, input?: unknown): RecoveryGuidance | undefined {
  switch (code) {
    case "INPUT_INVALID":
      return {
        outcome: "input-rejected", retry: "after-correction",
        requiresFreshApproval: tool !== "artifact.publish.status"
          && (/(?:^|[.-])(?:execute|undo|submit|publish)(?:[.-]|$)/.test(tool) || directWriteTools.has(tool)),
      };
    case "CAPABILITY_UNAVAILABLE":
    case "HEADLESS_PROJECT_UNAVAILABLE":
    case "HEADLESS_RENDER_UNAVAILABLE":
    case "MATERIALIZATION_PROVIDER_UNAVAILABLE":
    case "FINAL_CUT_PUBLISH_PROVIDER_UNAVAILABLE":
      return { outcome: "unavailable", retry: "never", nextReadOnlyTool: "connection.status", requiresFreshApproval: false };
    case "MEDIA_NOT_REGISTERED":
      if (headlessAnalysisTools.has(tool) && input && typeof input === "object" && "projectId" in input
        && typeof input.projectId === "string") {
        return { outcome: "unavailable", retry: "after-reinspection", nextReadOnlyTool: "headless.media.search", requiresFreshApproval: false };
      }
      return;
    case "HEADLESS_EDIT_PREVIEW_INVALID":
      if (tool !== "headless.edit.approved-execute") return;
      return { outcome: "stale-context", retry: "after-reinspection", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true };
    case "HEADLESS_FEEDBACK_STALE":
    case "STALE_CONTEXT":
    case "STALE_DECISION_PLAN":
    case "HEADLESS_FCPXML_STALE": {
      const analyzeHeadless = headlessAnalysisTools.has(tool) && input && typeof input === "object" && "projectId" in input
        && typeof input.projectId === "string";
      return {
        outcome: "stale-context", retry: "after-reinspection",
        nextReadOnlyTool: code === "STALE_DECISION_PLAN" && /^headless\.decision\.(approved-)?preview-/.test(tool)
          ? "headless.decision.plan" : analyzeHeadless ? "headless.project.inspect" : inspection(tool),
        requiresFreshApproval: !headlessAnalysisTools.has(tool),
      };
    }
    case "HEADLESS_ROUGH_CUT_HISTORY_UNCONFIRMED":
      return { outcome: "committed-unconfirmed", retry: "never", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true };
    case "HEADLESS_EDIT_UNCERTAIN":
    case "HEADLESS_UNDO_UNVERIFIED":
      return { outcome: "uncertain", retry: "never", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true };
    case "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED":
      return nativeUncertain(true);
    case "FINAL_CUT_NATIVE_PARTIAL_MUTATION":
    case "FINAL_CUT_NATIVE_UNCERTAIN":
    case "FINAL_CUT_NATIVE_UNDO_UNCERTAIN":
    case "FINAL_CUT_NATIVE_UNDO_OUTCOME_UNCERTAIN":
    case "FINAL_CUT_NATIVE_UNDO_VERIFICATION_FAILED":
    case "FINAL_CUT_NATIVE_BLADE_OUTCOME_UNCERTAIN":
    case "FINAL_CUT_NATIVE_PLACEMENT_OUTCOME_UNCERTAIN":
      return nativeUncertain(false);
    case "FINAL_CUT_NATIVE_SEARCH_TIMEOUT":
      if (tool === "editor.native.media.search") {
        return { outcome: "read-failed", retry: "read-only", nextReadOnlyTool: "connection.status", requiresFreshApproval: false };
      }
      if (tool === "editor.native.media.target") return nativeUncertain(false);
      return;
  }

  if (tool.startsWith("headless.decision.") && data?.status === "applied-unverified") {
    return { outcome: "committed-unconfirmed", retry: "never", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true };
  }
  if (tool.startsWith("editor.native.")) {
    if (data?.status === "ROLLED_BACK" && typeof data.beforeDigest === "string"
      && /^[a-f0-9]{64}$/.test(data.beforeDigest) && data.restoredDigest === data.beforeDigest) return;
    const evidence = data?.verification as { verified?: unknown; passed?: unknown } | undefined;
    const importDetails = data?.details as { partialImportPossible?: unknown } | undefined;
    if (evidence?.verified === false || evidence?.passed === false || data?.status === "UNCERTAIN" || data?.partial === true
      || (tool === "editor.native.media.import" && importDetails?.partialImportPossible === true)) return nativeUncertain(false);
  }
}

function withGuidance(result: CallToolResult, recovery: RecoveryGuidance): CallToolResult {
  return { ...result, _meta: { ...result._meta, "framekit/recovery": recovery } };
}

export function addRecoveryGuidance(tool: string, result: CallToolResult, input?: unknown): CallToolResult {
  if (result._meta?.["framekit/recovery"]) return result;
  if (!result.isError && !observesMutationOutcome(tool)) return result;
  const text = result.content?.[0];
  if (text?.type !== "text") return result;
  let data: Record<string, unknown> | undefined;
  if (text.text.startsWith("{")) {
    try { data = JSON.parse(text.text); } catch { return result; }
  }
  const code = data?.code ?? /^([A-Z][A-Z0-9_]+):/.exec(text.text)?.[1];
  if (tool === "rough-cut.plan" && result.isError && data) {
    const observationTrace = failedObservationTrace(input, code);
    if (observationTrace) result = { ...result, content: [
      { ...text, text: JSON.stringify({ ...data, observationTrace }) }, ...result.content.slice(1),
    ] };
  }
  const recovery = guidance(tool, code, data, input);
  const delivery = result.isError ? deliveryFailure(tool, input, code) : undefined;
  const legacy = recovery?.requiresFreshApproval && delivery?.dispatchCertainty === "unknown" && recovery.retry === "after-correction"
    ? { ...recovery, retry: "never" as const } : recovery;
  return withDelivery(legacy ? withGuidance(result, legacy) : result, delivery);
}

export function recoverThrownToolError(tool: string, error: unknown, input: unknown): CallToolResult | undefined {
  if (!(error instanceof Error)) return;
  const dispatched = dispatchPossible.has(error);
  if (error.name === "AbortError" && !dispatched) return;
  const message = error.message;
  const recovery = dispatched
    ? nativeUncertain(true)
    : guidance(tool, /^([A-Z][A-Z0-9_]+):/.exec(message)?.[1], undefined, input);
  const delivery = deliveryFailure(tool, input, /^([A-Z][A-Z0-9_]+):/.exec(message)?.[1], error);
  if (!recovery && !delivery) return;
  const response = withDelivery({ isError: true, content: [{ type: "text", text: message }] }, delivery);
  const result = recovery ? withGuidance(response, recovery) : response;
  originalErrors.set(result, error);
  return result;
}
