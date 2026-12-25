import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { FfmpegMediaMetadataProbe, FfmpegTimelineRenderer } from "@framekit/headless-renderer";
import { createCliHeadlessProjectService } from "./headless-projects.js";
import { createCliStarPromptCompletion } from "./star-prompt.js";

export async function runFcpxmlExport(args: string[]): Promise<void> {
  const { values, tokens } = parseArgs({
    args,
    options: {
      project: { type: "string" },
      output: { type: "string" },
      json: { type: "boolean" },
    },
    tokens: true,
  });
  const { project, output, json = false } = values;
  if (!project?.trim() || !output?.trim() || extname(output).toLowerCase() !== ".fcpxml" ||
    new Set(tokens.map((token) => token.kind === "option" && token.name)).size !== tokens.length) {
    throw new Error("Usage: framekit export fcpxml --project PROJECT_ID --output NEW_FILE.fcpxml [--json]");
  }

  const stateDirectory = process.env.FRAMEKIT_STATE_DIR ?? join(homedir(), ".framekit");
  const service = createCliHeadlessProjectService({
    directory: join(stateDirectory, "projects"),
    protectedStateDirectory: stateDirectory,
    mediaProbe: new FfmpegMediaMetadataProbe(),
    renderer: new FfmpegTimelineRenderer(),
  });
  const { timeline } = await service.open(project);
  const sequenceId = timeline.sequence.id;
  const result = await service.exportFcpxml(project, sequenceId, timeline.revision, output, exportTarget(project, sequenceId));

  process.stdout.write(json ? `${JSON.stringify(result)}\n` : `Verified FCPXML: ${JSON.stringify(result.artifact.path)}\n`);
  await createCliStarPromptCompletion({ json })({ kind: "fcpxml_exported", outcome: "succeeded" });
}

function exportIdentity(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

export function exportTarget(project: string, sequenceId: string) {
  const projectIdentity = exportIdentity(project);
  return {
    provider: "final-cut",
    libraryUid: "framekit-standalone-export",
    eventUid: `framekit-export-event-${projectIdentity}`,
    projectUid: `framekit-export-project-${projectIdentity}`,
    sequenceUid: `framekit-export-sequence-${exportIdentity(project, sequenceId)}`,
    eventName: "Framekit Exports",
    materialization: "versioned",
  } as const;
}
