import { stat } from "node:fs/promises";
import { FcpxmlDocumentAdapter } from "@framekit/final-cut";
import type { AgentVideoRuntime, ContextRevision, FramekitRenderParameters } from "@framekit/runtime";
import type { HeadlessProjectWorkflow } from "@framekit/headless-application";
import { projectSnapshotFromTimelineIr } from "./headless-project-snapshot.js";

export type Gate = "ready" | "blocked" | "unknown";

export function step(status: Gate, reason: string, nextAction: string) {
  return { status, reason, nextAction };
}

export const localSteps = {
  localXmlReadback: step("ready", "localXmlReadback", "Review the parsed artifact separately from native import."),
  projectSearch: step("ready", "projectSearch", "Use headless.media.search with this projectId and query."),
  usableShots: step("ready", "usableShots", "Review rough-cut.plan for this project and query."),
  renderPreflight: step("ready", "renderPreflight", "Review the output path before headless.render."),
  compiled: step("ready", "compiled", "Review the target before headless.fcpxml.export."),
  projectRequired: step("unknown", "projectRequired", "Choose a projectId from headless.project.list."),
  artifactRequired: step("unknown", "artifactRequired", "Supply an existing .fcpxml artifactPath for local readback."),
};

interface WorkflowInput {
  projectId?: string;
  sequenceId?: string;
  expectedRevision?: ContextRevision;
  query?: string;
  artifactPath?: string;
  render?: FramekitRenderParameters;
  fcpxml?: { outputPath: string; target: Parameters<HeadlessProjectWorkflow["exportFcpxml"]>[4] };
}

async function inspectXml(path?: string) {
  if (!path) return localSteps.artifactRequired;
  try {
    if (!path.endsWith(".fcpxml") || !(await stat(path)).isFile()) throw new Error("Invalid artifact");
    await FcpxmlDocumentAdapter.validateProjectFile(path);
    return localSteps.localXmlReadback;
  } catch {
    return step("blocked", "xmlReadbackFailed", "Check the file and export a readable FCPXML project.");
  }
}

export async function localCapabilities(
  runtime: AgentVideoRuntime, projects?: HeadlessProjectWorkflow, input: WorkflowInput = {},
) {
  const { projectId, sequenceId, expectedRevision, render, fcpxml, query } = input;
  const xmlValidation = await inspectXml(input.artifactPath);
  const unavailable = (result: ReturnType<typeof step>) => ({
    search: result, planning: result, render: result, xmlGeneration: result, xmlValidation,
  });
  if (!projects) return unavailable(step("blocked", "projectsUnavailable", "Configure the headless project service."));
  if (!projectId) return unavailable(localSteps.projectRequired);
  let project;
  try {
    project = await projects.open(projectId);
  } catch {
    return unavailable(step("blocked", "projectOrMediaUnavailable", "Check headless.project.inspect and restore missing or changed media."));
  }
  const search = await projects.searchMedia(projectId, query ?? "").then(
    () => localSteps.projectSearch,
    () => step("blocked", "searchUnavailable", "Check registered media with headless.project.inspect."),
  );
  const planning = await runtime.planRoughCutInProject({ query }, projectSnapshotFromTimelineIr(project.timeline)).then(
    plan => plan.shots.length
      ? localSteps.usableShots
      : { ...step("blocked", "noUsableShots", plan.diagnostics?.nextAction ?? "Check rough-cut.plan with this projectId."),
          diagnostics: plan.diagnostics },
    () => step("unknown", "planUnavailable", "Check rough-cut.plan with this projectId."),
  );
  const missing = step("unknown", "targetRequired", "Copy sequenceId and expectedRevision from headless.project.inspect.");
  if (!sequenceId || !expectedRevision) return { search, planning, render: missing, xmlGeneration: missing, xmlValidation };
  let rendering = step("unknown", "renderParametersRequired", "Supply headless.render parameters in workflow.render.");
  if (render) {
    const status = await projects.inspectRenderReadiness?.(projectId, sequenceId, render, expectedRevision).catch(() => "blocked" as const);
    rendering = status === "ready" ? localSteps.renderPreflight
      : status === "blocked" ? step("blocked", "renderUnavailable", "Check revision, timeline, output path, renderer and verifier dependencies.")
      : step("unknown", "renderUntested", "Use a renderer and verifier with read-only readiness checks.");
  }
  let xmlGeneration = step("unknown", "xmlTargetRequired", "Supply workflow.fcpxml with an outputPath and target.");
  if (fcpxml) {
    xmlGeneration = projects.inspectXmlReadiness
      ? await projects.inspectXmlReadiness(projectId, sequenceId, expectedRevision, fcpxml.outputPath, fcpxml.target).then(
        () => localSteps.compiled,
        () => step("blocked", "xmlExportUnavailable", "Check the revision, timeline, XML target and unused output path."),
      )
      : step("unknown", "xmlUntested", "Use a project provider with read-only XML preflight.");
  }
  return { search, planning, render: rendering, xmlGeneration, xmlValidation };
}
