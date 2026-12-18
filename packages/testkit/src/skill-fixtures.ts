import assert from "node:assert/strict";
import type {
  AgentVideoRuntime,
  RuntimeCapabilities,
  SkillDefinition,
  VerificationEngine,
} from "@framekit/runtime";
import { InMemoryEditorAdapter } from "./in-memory-editor.js";

/** Neutral Skill used to conformance-test runtime and adapter boundaries. */
export function createAddMarkerSkill(): SkillDefinition {
  return {
    manifest: {
      contractVersion: 1,
      id: "fixture.add-marker",
      version: "0.0.2",
      title: "Add marker",
      description: "Add one deterministic review marker to the active timeline.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          start: { type: "number", minimum: 0 },
        },
        required: ["name", "start"],
        additionalProperties: false,
      },
      requirements: {
        type: "anyOf",
        requirements: [
          {
            type: "allOf",
            requirements: [
              { type: "editor", capability: "timelineSnapshotRead" },
              { type: "editor", capability: "timelineWrite" },
              { type: "editor", capability: "readAfterWrite" },
              { type: "editor", capability: "rollback" },
              { type: "operation", operation: "add-marker" },
            ],
          },
          {
            type: "allOf",
            requirements: [
              { type: "editor", capability: "timelineSnapshotRead" },
              { type: "editor", capability: "timelineArtifactWrite" },
              { type: "editor", capability: "readAfterWrite" },
              { type: "editor", capability: "rollback" },
              { type: "operation", operation: "add-marker" },
            ],
          },
        ],
      },
      verification: { requireExpectedChange: true },
    },
    handler: {
      normalize: (input) => input as Record<string, unknown>,
      plan: (context, input) => ({
        operations: [{
          type: "add-marker" as const,
          timelineId: context.project.timeline.id,
          marker: {
            id: `fixture-marker-${String(input.start)}`,
            start: input.start as number,
            duration: 0,
            name: input.name as string,
          },
        }],
        affectedRanges: [{ start: input.start as number, end: input.start as number }],
        warnings: [],
      }),
    },
  };
}

/** Deterministic in-memory adapter sized for generic Skill conformance tests. */
export function createSkillConformanceAdapter(projectId = "conformance-memory"): InMemoryEditorAdapter {
  return new InMemoryEditorAdapter({
    projectId,
    projectName: "Conformance",
    timelineId: `${projectId}-timeline`,
    timelineName: "Main",
    clips: [],
  });
}

/** Metadata-only live capabilities that must keep mutation Skills unavailable. */
export function createMetadataOnlyCapabilities(): RuntimeCapabilities {
  return {
    editor: {
      projectRead: false,
      timelineSnapshotRead: false,
      timelineWrite: false,
      timelineArtifactWrite: false,
      readAfterWrite: false,
      incrementalChanges: false,
      rollback: false,
      assetDiscovery: false,
      liveStateRead: true,
      playheadWrite: false,
      frameCapture: false,
      canonicalTimelineMode: "metadata-only",
      projectCatalogRead: false,
      projectSelection: false,
      semanticOperations: {},
    },
    analyzers: {
      speechTranscribe: false,
      speechVad: false,
      audioLoudness: false,
      visualTrack: false,
    },
  };
}

/** Deterministic verification engine that forces rollback in conformance tests. */
export function createFailingVerificationEngine(detail = "forced verification failure"): VerificationEngine {
  return {
    verify: async () => ({
      passed: false,
      checks: [{ name: "conformance-fixture", passed: false, status: "failed", detail }],
    }),
  };
}

export interface AddMarkerConformanceResult {
  operationType: string | undefined;
  status: string;
  markerName: string | undefined;
  transactionId: string;
}

/** Run the neutral add-marker Skill discovery-to-verify lifecycle against any capable runtime. */
export async function runAddMarkerSkillConformance(
  runtime: AgentVideoRuntime,
  input: { name: string; start: number } = { name: "Conformance", start: 1 },
): Promise<AddMarkerConformanceResult> {
  const skill = createAddMarkerSkill();
  runtime.registerSkill(skill);
  const before = await runtime.inspectProject();
  const listed = runtime.listSkills();
  assert.ok(listed.some((item) => item.id === skill.manifest.id && item.version === skill.manifest.version));
  assert.equal(runtime.inspectSkill(skill.manifest.id, skill.manifest.version).version, skill.manifest.version);
  const availability = await runtime.inspectSkillAvailability(skill.manifest.id, skill.manifest.version);
  assert.equal(availability.availability.available, true);
  const preview = await runtime.previewSkill({
    skillId: skill.manifest.id,
    version: skill.manifest.version,
    baseRevision: before.revision,
    input,
  });
  assert.deepEqual(await runtime.inspectProject(), before);
  const execution = await runtime.executeSkill(preview.previewToken);
  assert.equal(execution.status, "VERIFIED");
  assert.equal(execution.rollback.attempted, false);
  assert.equal(execution.transactionIds.length, 1);
  const transactionId = execution.transactionIds[0]!;
  assert.equal(runtime.getTransaction(transactionId).status, "VERIFIED");
  const after = await runtime.inspectProject();
  assert.equal(after.timeline.markers[0]?.name, input.name);
  return {
    operationType: preview.plan.operations[0]?.type,
    status: execution.status,
    markerName: after.timeline.markers[0]?.name,
    transactionId,
  };
}
