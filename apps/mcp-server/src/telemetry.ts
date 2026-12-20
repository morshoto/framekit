import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import type {
  FramekitTelemetry,
  TelemetryAnalysisKind,
  TelemetryAnalysisOutcome,
  TelemetryEditorMode,
  TelemetryInstallChannel,
  TelemetryMcpToolOutcome,
  TelemetryNativeConnectionFailureReason,
  TelemetryPlanOutcome,
  TelemetryRenderOutcome,
} from "@framekit/runtime";
import { recoverOriginalToolError } from "./tools/recovery-guidance.js";

const ANALYSIS_TOOL_KINDS: Readonly<Record<string, TelemetryAnalysisKind>> = Object.freeze({
  "speech.analyze": "speech",
  "audio.analyze": "audio",
  "audio.noise.analyze": "audio",
  "visual.analyze": "visual",
  "media.understand": "media",
  "media.index": "media",
});

const PLAN_GENERATED_TOOLS = new Set([
  "rough-cut.plan",
  "rough-cut.construction.plan",
  "rough-cut.construction.preview",
  "editing.duration.plan",
  "headless.decision.plan",
  "headless.decision.preview-cut",
  "headless.decision.preview-music",
  "headless.decision.preview-captions",
  "headless.decision.approved-preview-cut",
  "headless.decision.approved-preview-music",
  "headless.decision.approved-preview-captions",
  "headless.edit.preview",
  "headless.edit.approved-preview",
  "headless.edit-json.preview",
  "headless.rough-cut.preview",
  "skill.preview",
  "timeline.edit.preview",
  "artifact.edit.preview",
  "editor.timeline.edit.preview",
  "session.edit.preview",
  "speech.filler.remove.preview",
  "audio.noise.reduce.preview",
  "color.correction.preview",
  "music.add.preview",
  "timeline.mask.add.preview",
]);

const APPROVAL_GATED_EXECUTE_TOOLS = new Set([
  "headless.edit.approved-execute",
  "headless.edit-json.execute",
  "headless.rough-cut.execute",
  "headless.decision.approved-execute-cut",
  "headless.decision.approved-execute-music",
  "headless.decision.approved-execute-captions",
]);

const DIRECT_PLAN_EXECUTE_TOOLS = new Set([
  "headless.edit.execute",
  "skill.execute",
  "timeline.edit.execute",
  "artifact.edit.execute",
  "editor.timeline.edit.execute",
  "session.edit.execute",
  "speech.filler.remove.execute",
  "audio.noise.reduce.execute",
  "color.correction.execute",
  "music.add.execute",
  "timeline.mask.add.execute",
]);

const NATIVE_OPERATION_TOOLS = new Set([
  "editor.native.edit",
  "editor.native.undo",
  "editor.native.disposable.execute",
  "editor.native.disposable.undo",
  "editor.native.operation.submit",
  "editor.native.operation.retry",
  "editor.native.operation.cancel",
  "editor.native.media.import",
  "editor.native.media.directory.execute",
  "editor.native.title.add.execute",
  "editor.native.picture-in-picture.execute",
  "editor.native.transition.add.execute",
  "editor.native.mask.execute",
  "editor.native.blade.execute",
  "editor.native.delete-range.execute",
  "editor.native.trim-to-duration.execute",
  "editor.native.media.append.execute",
  "editor.native.media.append.selected.execute",
  "editor.native.media.insert.execute",
  "artifact.publish",
  "artifact.publish.execute",
  "timeline.publish.new-project",
  "session.materialize.execute",
  "session.materialize.retry",
]);

export function resolveTelemetryEditorMode(input: {
  readonly envEditor?: string;
  readonly fcpxmlPath?: string;
  readonly canonicalNativeProviderEnabled?: boolean;
  readonly hasNativeEditor?: boolean;
  readonly hasHeadlessProjects?: boolean;
}): TelemetryEditorMode {
  const configured = input.envEditor?.trim().toLowerCase();
  if (configured === "final-cut-live") {
    if (input.canonicalNativeProviderEnabled) return "final_cut_native";
    if (input.fcpxmlPath) return "fcpxml";
    return "final_cut_native";
  }
  if (configured === "fixture") return "fixture";
  if (configured === "fcpxml") return "fcpxml";
  if (configured === "headless") return "headless";
  if (configured === "simulated-native" || configured === "simulated_native") return "simulated_native";
  if (configured === "final-cut-native" || configured === "final_cut_native") return "final_cut_native";
  if (input.hasNativeEditor) return "final_cut_native";
  if (input.hasHeadlessProjects) return "headless";
  return "fixture";
}

export function resolveTelemetryInstallChannel(moduleUrl: string): TelemetryInstallChannel {
  if (moduleUrl.includes("/dist-package/") || moduleUrl.includes("/node_modules/")) {
    return "npm";
  }
  if (moduleUrl.endsWith(".ts")) {
    return "source";
  }
  return "other";
}

/**
 * Wraps `server.registerTool` at the MCP execution boundary so every tool call
 * emits bounded, registry-conformant telemetry without altering stdio, input
 * validation, tool results, or native reservations.
 */
export function instrumentMcpServerTools(
  server: McpServer,
  telemetry: FramekitTelemetry | undefined,
  editorMode: TelemetryEditorMode,
): void {
  if (!telemetry || telemetry.mode === "off") {
    return;
  }

  const originalRegisterTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: (input: unknown, context: ServerContext) => Promise<CallToolResult> | CallToolResult,
  ) => unknown;

  (server as unknown as { registerTool: typeof originalRegisterTool }).registerTool = (
    name: string,
    config: unknown,
    callback: (input: unknown, context: ServerContext) => Promise<CallToolResult> | CallToolResult,
  ) => {
    // Reviewer submissions stay local, including malformed requests and failures.
    if (name === "headless.feedback.preview" || name === "headless.render.analyze") return originalRegisterTool(name, config, callback);
    const instrumentedCallback = async (input: unknown, context: ServerContext): Promise<CallToolResult> => {
      const startedAt = performance.now();
      let result: CallToolResult | undefined;
      let thrownError: unknown;
      let hasThrown = false;

      try {
        result = await callback(input, context);
      } catch (error) {
        thrownError = error;
        hasThrown = true;
      }

      const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1000);
      try {
        const recoveryError = recoverOriginalToolError(result);
        recordMcpToolBoundary(telemetry, {
          toolName: name,
          editorMode,
          input: isPlainObject(input) ? input : undefined,
          result,
          error: thrownError ?? recoveryError,
          hasThrown: hasThrown || recoveryError !== undefined,
          aborted: Boolean(context?.mcpReq?.signal?.aborted),
          durationSeconds,
        });
      } catch {
        // Telemetry must always fail open for editing.
      }

      if (hasThrown) {
        throw thrownError;
      }
      return result!;
    };

    return originalRegisterTool(name, config, instrumentedCallback);
  };
}

interface BoundaryObservation {
  readonly toolName: string;
  readonly editorMode: TelemetryEditorMode;
  readonly input: Record<string, unknown> | undefined;
  readonly result: CallToolResult | undefined;
  readonly error: unknown;
  readonly hasThrown: boolean;
  readonly aborted: boolean;
  readonly durationSeconds: number;
}

function recordMcpToolBoundary(telemetry: FramekitTelemetry, obs: BoundaryObservation): void {
  const payload = parseResultPayload(obs.result);
  const errorCode = extractBoundedErrorCode(obs.error, payload);
  const outcome = classifyToolOutcome(obs, payload, errorCode);

  telemetry.recordMcpToolExecution({
    toolName: obs.toolName,
    outcome,
    editorMode: obs.editorMode,
    durationSeconds: obs.durationSeconds,
  });

  // 1. Analysis completions
  const analysisKind = ANALYSIS_TOOL_KINDS[obs.toolName];
  if (analysisKind && outcome !== "invalid_input") {
    telemetry.recordAnalysisCompletion({
      analysisKind,
      outcome: toAnalysisOutcome(outcome),
    });
  }

  // 2. Plan lifecycle
  recordPlanLifecycleMetrics(telemetry, obs, payload, errorCode, outcome);

  // 3. FCPXML exports
  recordFcpxmlMetrics(telemetry, obs, payload, outcome);

  // 4. Render operations
  recordRenderMetrics(telemetry, obs, payload, outcome);

  // 5. Native connection failures
  recordNativeConnectionMetrics(telemetry, obs, payload, errorCode);

  // 6. Native operations
  if (NATIVE_OPERATION_TOOLS.has(obs.toolName)) {
    recordNativeOperationMetrics(telemetry, obs, payload, errorCode, outcome);
  }
}

function recordPlanLifecycleMetrics(
  telemetry: FramekitTelemetry,
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  errorCode: string | undefined,
  outcome: TelemetryMcpToolOutcome,
): void {
  if (PLAN_GENERATED_TOOLS.has(obs.toolName)) {
    telemetry.recordPlanLifecycle({
      stage: "generated",
      outcome: toPlanOutcome(outcome, errorCode),
    });
    return;
  }

  if (obs.toolName === "headless.brief.accept") {
    const rejected = outcome === "invalid_input" || obs.input?.confirmed !== true || isRejectionCode(errorCode);
    telemetry.recordPlanLifecycle({
      stage: "approved",
      outcome: rejected ? "rejected" : outcome === "unavailable" ? "unavailable" : outcome === "ok" ? "ok" : "failed",
    });
    return;
  }

  if (APPROVAL_GATED_EXECUTE_TOOLS.has(obs.toolName)) {
    const rejectedAtApproval = outcome === "invalid_input"
      || obs.input?.approved !== true
      || isApprovalRejectionCode(errorCode);
    if (rejectedAtApproval) {
      telemetry.recordPlanLifecycle({ stage: "approved", outcome: "rejected" });
      return;
    }
    if (outcome === "unavailable") {
      telemetry.recordPlanLifecycle({ stage: "approved", outcome: "unavailable" });
      return;
    }
    telemetry.recordPlanLifecycle({ stage: "approved", outcome: "ok" });
    const appliedUnverified = payload?.status === "applied-unverified";
    telemetry.recordPlanLifecycle({
      stage: "executed",
      outcome: outcome === "ok" && !appliedUnverified ? "ok" : "failed",
    });
    return;
  }

  if (DIRECT_PLAN_EXECUTE_TOOLS.has(obs.toolName)) {
    telemetry.recordPlanLifecycle({
      stage: "executed",
      outcome: toPlanOutcome(outcome, errorCode),
    });
  }
}

function recordFcpxmlMetrics(
  telemetry: FramekitTelemetry,
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  outcome: TelemetryMcpToolOutcome,
): void {
  if (obs.toolName === "headless.fcpxml.export") {
    if (outcome === "invalid_input") {
      telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "invalid_input" });
      return;
    }
    if (obs.hasThrown || obs.result?.isError || outcome !== "ok") {
      telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "failed" });
      return;
    }
    telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "ok" });
    telemetry.recordFcpxmlExport({ phase: "completed", outcome: "ok" });
    const artifact = isPlainObject(payload?.artifact) ? payload.artifact : undefined;
    if (artifact?.verified === true) {
      telemetry.recordFcpxmlExport({ phase: "verified", outcome: "ok" });
    }
    return;
  }

  if (obs.toolName === "headless.rough-cut.execute" && obs.input?.fcpxml && obs.input.approved === true && outcome !== "invalid_input") {
    if (obs.hasThrown || obs.result?.isError || outcome !== "ok") {
      telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "failed" });
      return;
    }
    const fcpxml = isPlainObject(payload?.fcpxml) ? payload.fcpxml : undefined;
    if (fcpxml) {
      telemetry.recordFcpxmlExport({ phase: "attempted", outcome: "ok" });
      telemetry.recordFcpxmlExport({ phase: "completed", outcome: "ok" });
      const artifact = isPlainObject(fcpxml.artifact) ? fcpxml.artifact : fcpxml;
      if (artifact.verified === true) {
        telemetry.recordFcpxmlExport({ phase: "verified", outcome: "ok" });
      }
    }
  }
}

function recordRenderMetrics(
  telemetry: FramekitTelemetry,
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  outcome: TelemetryMcpToolOutcome,
): void {
  if (obs.toolName === "headless.render") {
    if (outcome === "invalid_input") return;
    recordHeadlessRenderRecord(telemetry, payload, outcome);
    return;
  }

  if (obs.toolName === "headless.render.reverify") {
    if (outcome === "invalid_input") return;
    const verifiedOutcome: TelemetryRenderOutcome = payload?.status === "verified"
      ? "ok"
      : payload?.status === "unavailable" || outcome === "unavailable"
        ? "unavailable"
        : outcome === "cancelled"
          ? "cancelled"
          : "failed";
    telemetry.recordRenderOperation({ phase: "verified", outcome: verifiedOutcome, backend: "headless" });
    return;
  }

  if (obs.toolName === "headless.rough-cut.execute" && obs.input?.approved === true && outcome !== "invalid_input") {
    const renderRecord = isPlainObject(payload?.render) ? payload.render : undefined;
    if (renderRecord) {
      recordHeadlessRenderRecord(telemetry, renderRecord, outcome);
    }
    return;
  }

  if (obs.toolName === "timeline.export") {
    if (outcome === "invalid_input") return;
    if (outcome === "unavailable" || outcome === "cancelled" || obs.hasThrown || obs.result?.isError) {
      telemetry.recordRenderOperation({
        phase: "attempted",
        outcome: toRenderOutcome(outcome),
        backend: "final_cut_native",
      });
      return;
    }
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "ok", backend: "final_cut_native" });
    telemetry.recordRenderOperation({ phase: "completed", outcome: "ok", backend: "final_cut_native" });
    const metadata = isPlainObject(payload?.metadata) ? payload.metadata : undefined;
    if (typeof metadata?.outputDigest === "string" && metadata.outputDigest.length > 0) {
      telemetry.recordRenderOperation({ phase: "verified", outcome: "ok", backend: "final_cut_native" });
    }
  }
}

function recordHeadlessRenderRecord(
  telemetry: FramekitTelemetry,
  record: Record<string, unknown> | undefined,
  outcome: TelemetryMcpToolOutcome,
): void {
  if (outcome === "cancelled") {
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "cancelled", backend: "headless" });
    return;
  }
  if (record?.status === "passed") {
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "ok", backend: "headless" });
    telemetry.recordRenderOperation({ phase: "completed", outcome: "ok", backend: "headless" });
    telemetry.recordRenderOperation({ phase: "verified", outcome: "ok", backend: "headless" });
    return;
  }
  if (record?.status === "failed") {
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "ok", backend: "headless" });
    const innerOutcome = isPlainObject(record.outcome) ? record.outcome : undefined;
    const verification = isPlainObject(innerOutcome?.verification) ? innerOutcome.verification : undefined;
    if (verification && verification.passed === false) {
      telemetry.recordRenderOperation({ phase: "completed", outcome: "ok", backend: "headless" });
      telemetry.recordRenderOperation({ phase: "verified", outcome: "failed", backend: "headless" });
    } else {
      telemetry.recordRenderOperation({ phase: "completed", outcome: "failed", backend: "headless" });
    }
    return;
  }
  if (record?.status === "unavailable" || outcome === "unavailable") {
    telemetry.recordRenderOperation({ phase: "attempted", outcome: "unavailable", backend: "headless" });
    return;
  }
  telemetry.recordRenderOperation({ phase: "attempted", outcome: "failed", backend: "headless" });
}

function recordNativeConnectionMetrics(
  telemetry: FramekitTelemetry,
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  errorCode: string | undefined,
): void {
  if (obs.toolName === "connection.status") {
    const state = typeof payload?.state === "string" ? payload.state : undefined;
    const lastError = isPlainObject(payload?.lastError) ? payload.lastError : undefined;
    const lastErrorCode = typeof lastError?.code === "string" ? lastError.code : errorCode;
    if (state && state !== "ready" && (lastErrorCode || state === "unavailable" || state === "disconnected" || state === "needs-user-action")) {
      telemetry.recordNativeConnectionFailure({
        reason: classifyConnectionFailureReason(lastErrorCode),
      });
    }
    return;
  }

  if (obs.toolName.startsWith("editor.native.") && (obs.hasThrown || obs.result?.isError) && errorCode) {
    const reason = classifyConnectionErrorOnly(errorCode);
    if (reason) {
      telemetry.recordNativeConnectionFailure({ reason });
    }
  }
}

function recordNativeOperationMetrics(
  telemetry: FramekitTelemetry,
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  errorCode: string | undefined,
  outcome: TelemetryMcpToolOutcome,
): void {
  if (outcome === "invalid_input") return;
  if (obs.aborted || isAbortError(obs.error) || isCancelledCode(errorCode)) {
    telemetry.recordNativeOperation({ phase: "attempted", outcome: "cancelled" });
    return;
  }
  if (outcome === "unavailable" || isBlockedNativePayload(payload)) {
    const uncertain = hasUnprovenNativeReservation(payload);
    telemetry.recordNativeOperation({ phase: "attempted", outcome: uncertain ? "uncertain" : "unavailable" });
    if (uncertain) telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
    return;
  }

  if (isUncertainNativeError(errorCode, payload)) {
    telemetry.recordNativeOperation({ phase: "attempted", outcome: "uncertain" });
    telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
    return;
  }

  if (obs.hasThrown || obs.result?.isError) {
    telemetry.recordNativeOperation({ phase: "attempted", outcome: "failed" });
    return;
  }

  telemetry.recordNativeOperation({ phase: "attempted", outcome: "ok" });

  if (isUncertainNativePayload(payload)) {
    telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
    if (isExplicitlyVerificationFailedNativePayload(payload)) {
      telemetry.recordNativeOperation({ phase: "verified", outcome: "failed" });
    }
    return;
  }

  const status = typeof payload?.status === "string" ? payload.status : undefined;
  const state = typeof payload?.state === "string" ? payload.state : undefined;

  if (status === "ROLLED_BACK" || state === "rolled_back" || state === "failed" || status === "failed" || payload?.undone === false) {
    telemetry.recordNativeOperation({ phase: "completed", outcome: "failed" });
    if (isExplicitlyVerificationFailedNativePayload(payload)) {
      telemetry.recordNativeOperation({ phase: "verified", outcome: "failed" });
    }
    return;
  }

  if (state === "cancelled" || status === "cancelled") {
    telemetry.recordNativeOperation({ phase: "completed", outcome: "cancelled" });
    return;
  }

  if (isNonTerminalNativePayload(payload, state, status)) {
    return;
  }

  if (isExplicitlyVerificationFailedNativePayload(payload)) {
    telemetry.recordNativeOperation({ phase: "completed", outcome: "uncertain" });
    telemetry.recordNativeOperation({ phase: "verified", outcome: "failed" });
    return;
  }

  if (!isExplicitlyTerminalCompletedNativePayload(payload, state, status)) {
    return;
  }

  telemetry.recordNativeOperation({ phase: "completed", outcome: "ok" });

  if (isExplicitlyVerifiedNativePayload(payload)) {
    telemetry.recordNativeOperation({ phase: "verified", outcome: "ok" });
  }
}

function classifyToolOutcome(
  obs: BoundaryObservation,
  payload: Record<string, unknown> | undefined,
  errorCode: string | undefined,
): TelemetryMcpToolOutcome {
  if (obs.aborted || isAbortError(obs.error) || isCancelledCode(errorCode)) {
    return "cancelled";
  }

  if (obs.hasThrown || obs.result?.isError) {
    if (isInputInvalidCode(errorCode)) return "invalid_input";
    if (isUnavailableCode(errorCode) || payload?.status === "unavailable" || payload?.available === false) {
      return "unavailable";
    }
    return "failed";
  }

  const status = typeof payload?.status === "string" ? payload.status : undefined;
  const state = typeof payload?.state === "string" ? payload.state : undefined;

  if (status === "unavailable" || state === "unavailable" || status === "blocked" || state === "blocked" || payload?.available === false) {
    return "unavailable";
  }
  if (status === "cancelled" || state === "cancelled") {
    return "cancelled";
  }
  if (status === "failed" || state === "failed" || status === "applied-unverified") {
    return "failed";
  }
  return "ok";
}

function toAnalysisOutcome(outcome: TelemetryMcpToolOutcome): TelemetryAnalysisOutcome {
  if (outcome === "ok") return "ok";
  if (outcome === "unavailable") return "unavailable";
  if (outcome === "cancelled") return "cancelled";
  return "failed";
}

function toPlanOutcome(outcome: TelemetryMcpToolOutcome, errorCode: string | undefined): TelemetryPlanOutcome {
  if (outcome === "ok") return "ok";
  if (outcome === "unavailable") return "unavailable";
  if (outcome === "invalid_input" || isRejectionCode(errorCode)) return "rejected";
  return "failed";
}

function toRenderOutcome(outcome: TelemetryMcpToolOutcome): TelemetryRenderOutcome {
  if (outcome === "ok") return "ok";
  if (outcome === "unavailable") return "unavailable";
  if (outcome === "cancelled") return "cancelled";
  return "failed";
}

function classifyConnectionFailureReason(code: string | undefined): TelemetryNativeConnectionFailureReason {
  if (!code) return "other";
  const upper = code.toUpperCase();
  if (upper.includes("SOCKET") || upper === "ENOENT" || upper === "ECONNREFUSED") return "socket_unavailable";
  if (upper.includes("TIMEOUT") || upper === "ETIMEDOUT") return "timeout";
  if (upper.includes("PROTOCOL") || upper.includes("PARSE") || upper.includes("MALFORMED")) return "protocol_error";
  if (upper.includes("CAPABILITY") || upper.includes("UNAVAILABLE")) return "capability_unavailable";
  if (upper.includes("DISCONNECT") || upper.includes("CLOSED") || upper.includes("ECONNRESET")) return "bridge_disconnected";
  return "other";
}

function classifyConnectionErrorOnly(code: string): TelemetryNativeConnectionFailureReason | undefined {
  const upper = code.toUpperCase();
  if (upper.includes("SOCKET") || upper === "ECONNREFUSED") return "socket_unavailable";
  if (upper.includes("BRIDGE_DISCONNECT") || upper === "ECONNRESET") return "bridge_disconnected";
  if (upper.includes("PROTOCOL_ERROR")) return "protocol_error";
  if (upper.includes("CONNECTION_TIMEOUT")) return "timeout";
  return undefined;
}

function isUncertainNativeError(code: string | undefined, payload: Record<string, unknown> | undefined): boolean {
  if (payload?.uncertain === true || payload?.partialMutation === true) return true;
  if (!code) return false;
  const upper = code.toUpperCase();
  return upper.includes("UNCERTAIN") || upper.includes("PARTIAL_MUTATION") || upper.includes("DISPATCH_UNVERIFIED");
}

const NON_TERMINAL_NATIVE_STATES = new Set([
  "planned",
  "waiting_for_final_cut",
  "executing",
  "verifying",
  "publishing",
  "awaiting-confirmation",
]);

const NON_TERMINAL_NATIVE_STATUSES = new Set([
  "planned",
  "pending",
  "in_progress",
  "running",
  "queued",
]);

function isBlockedNativePayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  return payload.state === "blocked" || payload.status === "blocked";
}

function isNonTerminalNativePayload(
  payload: Record<string, unknown> | undefined,
  state: string | undefined,
  status: string | undefined,
): boolean {
  if (!payload) return true;
  if (payload.completed === false) return true;
  if (state && NON_TERMINAL_NATIVE_STATES.has(state)) return true;
  if (status && NON_TERMINAL_NATIVE_STATUSES.has(status)) return true;
  return false;
}

function isExplicitlyTerminalCompletedNativePayload(
  payload: Record<string, unknown> | undefined,
  state: string | undefined,
  status: string | undefined,
): boolean {
  if (!payload) return false;
  if (payload.completed === true) return true;
  if (state === "completed" || state === "verified") return true;
  if (status === "VERIFIED" || status === "completed") return true;
  if (payload.undone === true) return true;
  return isExplicitlyVerifiedNativePayload(payload);
}

function hasUnprovenNativeReservation(payload: Record<string, unknown> | undefined): boolean {
  const reservation = payload?.recoveryReservation;
  return isPlainObject(reservation) && reservation.reason === "native-quiescence-unproven";
}

function isUncertainNativePayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const state = typeof payload.state === "string" ? payload.state : undefined;
  const status = typeof payload.status === "string" ? payload.status : undefined;
  if (state === "verification-pending" || state === "awaiting-final-cut") return true;
  if (status === "uncertain" || status === "UNCERTAIN" || status === "applied-unverified" || status === "partial") return true;
  if (payload.uncertain === true || payload.partial === true || Boolean(payload.dispatchError)) return true;
  const readback = isPlainObject(payload.readback) ? payload.readback : undefined;
  if (readback?.status === "unverified") return true;
  if (hasUnprovenNativeReservation(payload)) return true;
  if (payload.quiescence === "unproven" && !isExplicitlyVerifiedNativePayload(payload)) return true;
  return false;
}

function isExplicitlyVerifiedNativePayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const verification = isPlainObject(payload.verification) ? payload.verification : undefined;
  if (verification?.verified === true || verification?.passed === true || verification?.status === "verified") {
    return true;
  }
  const evidence = isPlainObject(payload.evidence) ? payload.evidence : undefined;
  const evidenceVerification = isPlainObject(evidence?.verification) ? evidence.verification : undefined;
  if (evidenceVerification?.status === "verified") {
    return true;
  }
  if (payload.completed === true && payload.verified === true) {
    return true;
  }
  const result = isPlainObject(payload.result) ? payload.result : undefined;
  if (payload.state === "verified" && result?.verified === true) {
    return true;
  }
  return false;
}

function isExplicitlyVerificationFailedNativePayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const verification = isPlainObject(payload.verification) ? payload.verification : undefined;
  if (verification?.verified === false || verification?.passed === false || verification?.status === "failed") {
    return true;
  }
  const evidence = isPlainObject(payload.evidence) ? payload.evidence : undefined;
  const evidenceVerification = isPlainObject(evidence?.verification) ? evidence.verification : undefined;
  return evidenceVerification?.status === "failed";
}

function isInputInvalidCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return upper === "INPUT_INVALID"
    || upper === "SKILL_INPUT_INVALID"
    || upper === "TIMELINE_IR_INVALID"
    || upper === "HEADLESS_PROJECT_INVALID"
    || upper === "INVALID_ARTIFACT_TARGET"
    || upper === "PUBLISH_SOURCE_REQUIRED"
    || upper.endsWith("_INVALID");
}

function isUnavailableCode(code: string | undefined): boolean {
  if (!code) return false;
  return code.toUpperCase().includes("UNAVAILABLE");
}

function isCancelledCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return upper.includes("CANCELLED") || upper.includes("ABORTED");
}

function isApprovalRejectionCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return upper.includes("APPROVAL")
    || upper.includes("CONFIRM")
    || upper.includes("PLAN_DIGEST")
    || upper.includes("PREVIEW_TOKEN")
    || upper.includes("RECONCILIATION_REQUIRED");
}

function isRejectionCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return isApprovalRejectionCode(upper)
    || upper.includes("REJECTED")
    || upper.includes("MISMATCH")
    || upper.includes("STALE")
    || upper.includes("OUT_OF_BOUNDS");
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

function extractBoundedErrorCode(
  error: unknown,
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (typeof payload?.code === "string" && payload.code.length > 0 && payload.code.length <= 80) {
    return payload.code;
  }
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const code = (error as { code: string }).code;
    if (code.length > 0 && code.length <= 80) return code;
  }
  if (error instanceof Error) {
    const prefix = error.message.split(":", 1)[0]?.trim();
    if (prefix && /^[A-Z0-9_]+$/.test(prefix) && prefix.length <= 80) {
      return prefix;
    }
  }
  return undefined;
}

function parseResultPayload(result: CallToolResult | undefined): Record<string, unknown> | undefined {
  if (!result || !Array.isArray(result.content)) return undefined;
  const textItem = result.content.find(
    (entry): entry is { type: "text"; text: string } =>
      Boolean(entry) && typeof entry === "object" && entry.type === "text" && typeof entry.text === "string",
  );
  if (!textItem || !textItem.text.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(textItem.text) as unknown;
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
