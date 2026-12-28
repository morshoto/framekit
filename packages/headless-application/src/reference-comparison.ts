import { isDeepStrictEqual } from "node:util";
import { planReferenceTreatments, verifyLocalMediaSource, type MediaSourceIdentity, type ReferenceStyle } from "@framekit/runtime";
import type { CreativeBriefTarget, HeadlessCreativeBriefService } from "./creative-brief-service.js";
import type { HeadlessProjectWorkflow } from "./headless-projects.js";
import { externalEditOperations, verifyConnectedAudioBounds, verifyExternalEditExportable } from "./external-edit.js";

export type ReferenceAnalyzer = (source: MediaSourceIdentity, signal: AbortSignal) => Promise<ReferenceStyle>;

export async function compareReferenceTreatments(briefs: HeadlessCreativeBriefService, projects: HeadlessProjectWorkflow,
  analyze: ReferenceAnalyzer | undefined, input: CreativeBriefTarget & { expectedDigest: string;
    reference: { path: string; sha256: string; authorized: true } }, signal: AbortSignal) {
  if (!analyze || input.reference.authorized !== true) throw new Error("REFERENCE_UNAVAILABLE: authorized local analysis required");
  const plan = await briefs.planScenes(input);
  if (plan.status !== "proposed") throw new Error("TREATMENT_UNAVAILABLE: resolve missing evidence and accept the scene brief first");
  const { record } = await briefs.inspect(input);
  if (record.digest !== input.expectedDigest || record.state !== "accepted") throw new Error("STALE_BRIEF: refresh the brief");
  const project = await projects.inspect(input.projectId);
  const { resources } = project.timeline;
  const source = { mediaId: "reference", source: input.reference.path, sourceDigest: input.reference.sha256 };
  if (resources.some(r => r.sourceDigest?.replace(/^sha256:/, "") === source.sourceDigest)) {
    throw new Error("REFERENCE_OVERLAP: reference bytes must be separate from project sources");
  }
  const style = await analyze(source, signal);
  const candidates = [];
  for (const treatment of planReferenceTreatments(plan, record.brief.durationSeconds.min, style)) {
    signal.throwIfAborted();
    const clips = treatment.shots.map(({ evidence, sourceStartTime, durationTime }, index) => {
      const resource = resources.find(item => item.id === evidence.sourceId);
      if (!resource?.sourceDigest || resource.sourceDigest.replace(/^sha256:/, "") !== evidence.sourceDigest?.replace(/^sha256:/, "")) {
        throw new Error("STALE_CONTEXT: event source changed");
      }
      if (resource.metadata?.streams.some(stream => stream.kind === "audio")) {
        verifyConnectedAudioBounds(resource, sourceStartTime, durationTime, "TREATMENT_UNAVAILABLE");
      }
      return { id: treatment.name + "-" + index, mediaId: resource.id, sourceStartTime, durationTime };
    });
    const edit = { schemaVersion: 1 as const, clips };
    const operations = externalEditOperations(edit, project.timeline, input.expectedRevision);
    const preview = await projects.previewEdit(input.projectId, { schemaVersion: 1, expectedRevision: input.expectedRevision, operations }, input.sequenceId);
    if (!isDeepStrictEqual(project, preview.before)) throw new Error("STALE_CONTEXT: project changed during comparison");
    verifyExternalEditExportable(preview.after.timeline);
    candidates.push({ ...treatment, edit, warnings: preview.warnings });
  }
  await verifyLocalMediaSource(source, signal);
  if (!isDeepStrictEqual(plan, await briefs.planScenes(input))) throw new Error("STALE_BRIEF: refresh the comparison");
  return { schemaVersion: 1, binding: plan.binding, frameDuration: plan.frameDuration, referenceDigest: source.sourceDigest,
    style, candidates, reviewRequired: true,
    notice: "Check action meaning, trim handles and source audio. Preview the chosen edit with headless.edit-json.preview before explicit approval." };
}
