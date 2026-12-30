import { inspectFreshLibraryDestination } from "@framekit/final-cut";
import type { HeadlessRoughCutRequest, HeadlessRoughCutExecution } from "@framekit/headless-application";
import type { z } from "zod/v4";
import type { guidedSchema } from "./guided-rough-cut.js";
import type { deliveryResolver } from "./delivery-preference.js";
import { recoveryBlocked } from "./fresh-project-readiness.js";
import type { McpServerOptions } from "./server.js";

type Resolve = ReturnType<typeof deliveryResolver>;
type Choice = Awaited<ReturnType<Resolve>>;
type Intent = NonNullable<HeadlessRoughCutRequest["delivery"]>;

export async function selectDelivery(input: z.output<typeof guidedSchema>, resolve: Resolve) {
  let choice = await resolve({ destination: input.destination, projectDestination: input.projectDestination });
  // Preserve existing explicit output pairs when no preference was supplied.
  if (choice.origin === "detected" && (input.targetLibraryPath || input.xmlPath)) {
    choice = await resolve({ destination: input.targetLibraryPath ? "final-cut" : "mp4-fcpxml" });
  }
  const { destination, origin } = choice;
  const native = destination === "final-cut";
  if (!destination || choice.reason === "unsupportedAdapter" || (native && !input.targetLibraryPath)
    || (destination !== "mp4" && !input.xmlPath) || (!native && input.assistance === "manual")) {
    return { pause: {
      delivery: { ...choice, lastVerifiedStage: "none", state: "waiting-for-input", nativeVerified: false },
      next: !destination || choice.reason === "unsupportedAdapter"
        ? { action: "choose-destination", tool: "connection.delivery", arguments: {}, instruction: choice.nextAction }
        : { action: "provide-destination", instruction: native
          ? "Supply xmlPath and a fresh targetLibraryPath for Final Cut before planning."
          : "For local delivery omit manual assistance and supply xmlPath when requesting FCPXML." },
    } };
  }
  const automatic = native && input.assistance !== "manual";
  const intent: Intent = {
    destination, origin, projectName: input.name, mode: automatic ? "automatic" : native ? "manual" : "local",
    activate: automatic, verify: native,
    ...(native ? { targetLibraryPath: input.targetLibraryPath, eventName: input.eventName ?? "Framekit Event" } : {}),
  };
  return { choice, intent, input: { ...input, xmlPath: destination === "mp4" ? undefined : input.xmlPath,
    eventName: intent.eventName ?? input.eventName } };
}

export function reviewedDelivery(request: HeadlessRoughCutRequest, planDigest: string, choice: Choice | "cancelled" | undefined) {
  if (!request.delivery) return;
  return { ...request.delivery, planDigest, projectId: request.projectId, sequenceId: request.sequenceId,
    revision: request.plan.revision, lastVerifiedStage: "preview", nativeVerified: false,
    state: choice === "cancelled" ? "cancelled" : "waiting-for-input",
    outputs: { mp4: { path: request.render.outputPath }, ...(request.fcpxml ? { fcpxml: { path: request.fcpxml.path } } : {}) },
    ...(choice && choice !== "cancelled" ? { readiness: choice.readiness, reason: choice.reason, nextAction: choice.nextAction } : {}) };
}

export async function completedDelivery(executed: HeadlessRoughCutExecution, intent: Intent, choice: Choice,
  options: McpServerOptions) {
  const xml = "verified" in executed.fcpxmlArtifact ? executed.fcpxmlArtifact : undefined;
  const artifact = (executed.render.outcome as { verification: { artifact: { path: string; fileDigest: string } } }).verification.artifact;
  const delivery = {
    ...intent, planDigest: executed.planDigest, executionId: executed.executionId,
    projectId: executed.after.timeline.project.id, sequenceId: executed.after.timeline.sequence.id,
    revision: executed.after.timeline.revision, nativeVerified: false,
    outputs: { mp4: { path: artifact.path, digest: artifact.fileDigest, renderId: executed.render.renderId },
      ...(xml ? { fcpxml: { path: xml.path, digest: xml.digest } } : {}) },
    lastVerifiedStage: xml ? "mp4-fcpxml" : "mp4",
  };
  if (!xml || intent.mode === "local") return { delivery: { ...delivery, state: "complete" }, next: null };
  const targetLibraryPath = intent.targetLibraryPath!;
  const retained = await recoveryBlocked(options);
  const fresh = await inspectFreshLibraryDestination(targetLibraryPath);
  if (retained || fresh !== "ready") {
    return { delivery: { ...delivery, state: "blocked" }, next: retained
      ? { tool: "editor.native.recovery.evidence.inspect", arguments: {}, instruction: "Retain the reservation. Do not import." }
      : { action: "check-target", instruction: "Check the reviewed new library path. Never replace an existing library." } };
  }
  if (intent.mode === "manual") {
    try {
      const proof = await options.headlessProjects!.verifyPublishableRoughCut(executed.executionId, xml.path);
      return { delivery: { ...delivery, state: "waiting-for-input", lastVerifiedStage: "package-ready" },
        next: { action: "manual-handoff", instruction: "Review the linked sources and import the unchanged XML once into the reviewed new library. Report this as assisted and unverified.",
          package: { ...delivery.outputs, sources: proof.sourceMediaDigests, targetLibraryPath } } };
    } catch {
      return { delivery: { ...delivery, state: "blocked" },
        next: { action: "inspect", instruction: "Recheck the approved sources, revision and outputs before handoff." } };
    }
  }
  const available = !!options.projectPublisher;
  const readinessCheck = { tool: "connection.status", arguments: { operation: "createFreshProject", targetLibraryPath },
    instruction: "For a new job only, check readiness before dispatch. If stopped, obtain separate launch approval and follow the host guidance only when the installed schema supports confirmLaunch. Recheck the loaded build before import." };
  return { delivery: { ...delivery, readinessCheck, state: available && choice.resolved ? "waiting-for-input" : "blocked",
    reason: available ? choice.reason : "publisherUnavailable" },
    next: { tool: available ? "artifact.publish.preview" : "editor.native.handoff.readiness",
      arguments: available ? { headlessExecutionId: executed.executionId, artifactPath: xml.path, targetLibraryPath }
        : { operation: "createFreshProject", targetLibraryPath },
      instruction: available ? "Prepare one job without dispatch. " + choice.nextAction
        : "Configure headed publishing and check readiness. Keep this execution and its verified files." } };
}
