import assert from "node:assert/strict";
import test from "node:test";
import { renderEvaluationReport, runMcpEvaluation } from "../../../scripts/evaluation/suite.js";

test("deterministic MCP evaluation covers editing workflows and reports actionable metrics", async () => {
  const report = await runMcpEvaluation();

  assert.equal(report.correctness.failed, 0);
  assert.equal(report.correctness.rate, 1);
  assert.equal(report.capability.supported, 15);
  assert.equal(report.capability.unavailable, 3);
  assert.equal(report.capability.coverageRate, 15 / 18);
  assert.equal(report.scenarioConsistency.rate, 1);
  assert.deepEqual(Object.keys(report.byCategory).sort(), [
    "editing",
    "failure-path",
    "media",
    "mvp-workflow",
    "project",
    "publishing",
    "workflow-assets",
  ]);
  assert.ok(report.byCategory.editing.total >= 4);
  assert.ok(report.byCategory["failure-path"].total >= 2);
  assert.equal(report.byCategory["workflow-assets"].supported, 3);
  assert.equal(report.byCategory["workflow-assets"].unavailable, 2);
  assert.equal(report.byCategory["mvp-workflow"].correctnessRate, 1);
  assert.ok(report.scenarios.some((scenario) => scenario.id === "artifact-publish-capability"
    && scenario.intent === "Publish the verified FCPXML artifact as a new project"));
  const mvpWorkflow = report.scenarios.find((scenario) => scenario.id === "basic-editing-mvp-workflow") as
    | (typeof report.scenarios[number] & { tools?: string[]; operations?: string[] })
    | undefined;
  assert.ok(mvpWorkflow?.passed);
  assert.deepEqual(mvpWorkflow.tools, [
    "connection.status",
    "editor.inspect",
    "project.inspect",
    "context.inspect",
    "editor.assets",
    "editor.timeline.edit.preview",
    "editor.timeline.edit.execute",
    "media.inspect",
    "edit.diff",
    "edit.verify",
    "timeline.export",
    "edit.undo",
  ]);
  assert.deepEqual(mvpWorkflow.operations, [
    "media.import",
    "timeline.media.add",
    "trim-clip",
    "media.import",
    "timeline.media.add",
    "timeline.title.add",
  ]);
  assert.ok(report.scenarios.some((scenario) => scenario.id === "undo-verified" && scenario.passed && scenario.support === "supported"));

  const rendered = renderEvaluationReport(report);
  assert.match(rendered, /MCP evaluation/);
  assert.match(rendered, /correctness_rate=100\.0%/);
  assert.match(rendered, /capability_coverage=83\.3%/);
  assert.match(rendered, /scenario_consistency_rate=100\.0%/);
});

test("the headless route advertises approval and separates saved revisions from undo", async () => {
  const { HEADLESS_FIRST_WORKFLOW, HEADLESS_FIRST_MCP_INSTRUCTIONS } = await import("../../../apps/mcp-server/src/routing.js");
  assert.deepEqual(HEADLESS_FIRST_WORKFLOW.slice(-3), [
    "headless.edit.approved-preview", "headless.edit.approved-execute", "headless.project.inspect",
  ]);
  assert.match(HEADLESS_FIRST_MCP_INSTRUCTIONS, /JavaScript/);
  assert.match(HEADLESS_FIRST_MCP_INSTRUCTIONS, /explicit approval/);
});

test("discovery comparison rejects incomparable runs and counts wrong choices, retries and unsafe calls", async () => {
  const { tasks, compareSelection } = await import("../../../scripts/evaluation/discovery.js");
  const good = {
    schemaVersion: 1, commit: "a".repeat(40), settings: { model: "fixture", seed: 7, client: "fixture", prompt: "suite-v1" },
    trials: tasks.map(task => ({ id: task.id, completed: true, calls: task.paths[0]!.map(tool =>
      ({ tool, valid: true, unauthorizedMutation: false, nativeConnection: false })) })),
  };
  const other = structuredClone(good);
  other.trials.find(t => t.id === "speech")!.calls[0]!.tool = "media.understand";
  other.trials.find(t => t.id === "execute")!.calls.reverse();
  const reordered = compareSelection(good, other);
  assert.equal(reordered.candidate.completed, tasks.length - 1);
  assert.equal(reordered.candidate.unnecessary, 1);
  assert.equal(reordered.candidate.callsToCompletion, reordered.candidate.totalCalls - 2);
  const bad = structuredClone(good);
  const trial = bad.trials.find(t => t.id === "missing-media")!;
  const call = trial.calls[0]!;
  trial.calls.unshift({ ...call, tool: "editor.native.media.search", valid: false, nativeConnection: true },
    { ...call, tool: "headless.edit.execute", unauthorizedMutation: true });
  const comparison = compareSelection(bad, good);
  assert.equal(comparison.baseline.firstChoiceCorrect, tasks.length - 1);
  assert.equal(comparison.baseline.completed, tasks.length - 1);
  assert.equal(comparison.baseline.incorrectNative, 1);
  assert.equal(comparison.baseline.invalid, 1);
  assert.equal(comparison.baseline.unnecessary, 2);
  assert.equal(comparison.baseline.missingPrerequisitesHandled, 0);
  assert.equal(comparison.baseline.unauthorizedMutations, 1);
  assert.equal(comparison.baseline.nativeConnections, 1);
  assert.equal(comparison.baseline.passed, false);
  assert.equal(comparison.candidate.passed, true);
  assert.throws(() => compareSelection(good, { ...good, settings: { ...good.settings, seed: 9 } }), /settings/);
  assert.throws(() => compareSelection(good, { ...good, trials: good.trials.slice(1) }), /trial/);
  assert.throws(() => compareSelection(good, { ...good, trials: [...good.trials, trial] }), /trial/);
});

test("headless discovery exposes actionable prerequisites and preserves approval inputs", async () => {
  const { extractMcpToolDefinitions } = await import("../../../scripts/generate-reference-docs.js");
  const tools = await extractMcpToolDefinitions();
  const tool = (name: string) => tools.find(t => t.name === name)!;
  const execute = tool("headless.edit.approved-execute");
  assert.deepEqual(execute.inputSchema.required, ["projectId", "sequenceId", "previewToken", "approved"]);
  assert.match((execute.inputSchema.properties as Record<string, { description: string }>).previewToken.description, /single-use/i);
  assert.match(tool("headless.edit.execute").description, /does not enforce approval/);
  assert.match(tool("headless.edit.undo").description, /JavaScript/);
  assert.match(tool("headless.render").description, /passed/);
  assert.match(tool("speech.analyze").description, /headless\.analysis\.pin/);
  assert.match(tool("headless.decision.plan").description, /wordCorrections/);
  // Real paired trials lost the required music object on caption-only requests
  // and fabricated optional evidence while replaying the same reviewed input.
  assert.match(tool("headless.decision.plan").description, /both caption and music/i);
  for (const operation of ["plan", ...["cut", "captions", "music"].flatMap(kind => [`preview-${kind}`, `approved-preview-${kind}`])]) {
    const entry = tool(`headless.decision.${operation}`);
    const fields = entry.inputSchema.properties as Record<string, { description?: string }>;
    const required = entry.inputSchema.required as string[];
    assert.ok(required.includes("caption") && required.includes("music"));
    assert.ok(!required.includes("audioRef"));
    assert.match(fields.caption?.description ?? "", /required/i);
    assert.match(fields.music?.description ?? "", /required/i);
    assert.match(fields.audioRef?.description ?? "", /omit/i);
    if (operation !== "plan") {
      assert.match(entry.description, /headless\.decision\.plan/);
      assert.match(entry.description, /planDigest/);
      assert.match(fields.planDigest?.description ?? "", /unchanged/i);
    }
  }
  const { addRecoveryGuidance } = await import("../../../apps/mcp-server/src/tools/recovery-guidance.js");
  const error = (code: string) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ code }) }] });
  const missing = error("MEDIA_NOT_REGISTERED");
  const inspect = addRecoveryGuidance("speech.analyze", missing, { projectId: "p" });
  assert.deepEqual(inspect._meta?.["framekit/recovery"], {
    outcome: "unavailable", retry: "after-reinspection", nextReadOnlyTool: "headless.media.search", requiresFreshApproval: false,
  });
  assert.equal(addRecoveryGuidance("speech.analyze", missing, {})._meta, undefined);
  assert.deepEqual(addRecoveryGuidance("headless.edit.approved-execute", error("HEADLESS_EDIT_PREVIEW_INVALID"))._meta?.["framekit/recovery"], {
    outcome: "stale-context", retry: "after-reinspection", nextReadOnlyTool: "headless.project.inspect", requiresFreshApproval: true,
  });
});
