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
  const { extractMcpToolDefinitions, buildExampleCall, documentedInput } = await import("../../../scripts/generate-reference-docs.js");
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  const validator = new AjvJsonSchemaValidator();
  const tools = await extractMcpToolDefinitions();
  const tool = (name: string) => tools.find(t => t.name === name)!;
  const execute = tool("headless.edit.approved-execute");
  assert.deepEqual(execute.inputSchema.required, ["projectId", "sequenceId", "previewToken", "approved"]);
  assert.match((execute.inputSchema.properties as Record<string, { description: string }>).previewToken.description, /single-use/i);
  assert.match(tool("headless.edit.execute").description, /does not enforce approval/);
  assert.match(tool("headless.edit.undo").description, /JavaScript/);
  // An object-valued binding was incorrectly nested inside revision.id on Undo.
  const undo = tool("headless.edit.undo").inputSchema;
  const undoRevision = (undo.properties as Record<string, { type: string; description: string }>).expectedRevision!;
  assert.equal(undoRevision.type, "object");
  assert.ok((undo.required as string[]).includes("expectedRevision"));
  assert.match(undoRevision.description, /entire.*binding.*before MCP validation/i);
  assert.match(tool("headless.render").description, /passed/);
  // The client may require an exact argument match even when registration
  // itself checks only the revision ID and sequence.
  const registration = tool("headless.media.register").inputSchema;
  const revision = (registration.properties as Record<string, { description: string }>).expectedRevision!;
  assert.match(revision.description, /copy.*id.*sequence.*timestamp.*unchanged/i);
  assert.ok(!(registration.required as string[]).includes("expectedRevision"));
  assert.match(tool("speech.analyze").description, /headless\.analysis\.pin/);
  assert.match(tool("headless.decision.plan").description, /wordCorrections/);
  // Real paired trials lost the required music object on caption-only requests
  // and fabricated optional evidence while replaying the same reviewed input.
  assert.match(tool("headless.decision.plan").description, /both caption and music/i);
  for (const operation of ["plan", ...["cut", "captions", "music"].flatMap(kind => [`preview-${kind}`, `approved-preview-${kind}`])]) {
    const entry = tool(`headless.decision.${operation}`);
    const display = documentedInput(entry.inputSchema);
    const fields = display.properties as Record<string, { description?: string }>;
    const alternatives = display.anyOf as { required: string[] }[] | undefined;
    const validate = validator.getValidator(entry.inputSchema);
    const example = buildExampleCall(entry).arguments;
    if (operation === "plan") {
      for (const key of ["caption", "music", "revision"]) assert.equal(typeof example[key], "object");
    } else if (operation.endsWith("cut")) assert.equal(typeof example.candidateIndex, "number");
    const original = { projectId: "p", timelineId: "s", occurrenceId: "v", revision: { id: "r", sequence: 0, timestamp: "t" },
      caption: { style: "basic", maxWordsPerGroup: 3, maxCharsPerLine: 20, maxLines: 2 },
      music: { occurrenceId: "music", placement: { start: 0, end: 1 }, targetLane: 1,
        context: { speech: "unknown", audioEvidence: "unavailable" }, capabilities: { staticMusicPreview: false, ducking: false, fades: false } } };
    const selection = operation === "plan" ? {} : { planDigest: "sha256:" + "a".repeat(64), ...(operation.endsWith("cut") ? { candidateIndex: 1 } : {}) };
    assert.equal(validate({ ...original, ...selection }).valid, true);
    assert.equal(validate({ ...original, ...selection, music: undefined }).valid, false);
    const required = operation === "plan" ? entry.inputSchema.required as string[]
      : alternatives!.find(branch => !branch.required.includes("planRef"))!.required;
    assert.ok(required.includes("caption") && required.includes("music"));
    assert.ok(!required.includes("audioRef"));
    assert.match(fields.caption?.description ?? "", /required/i);
    assert.match(fields.music?.description ?? "", /required/i);
    assert.match(fields.audioRef?.description ?? "", /omit/i);
    if (operation !== "plan") {
      const compact = { projectId: "p", planRef: "ref", ...selection };
      // Legacy clients that ignore anyOf must still be able to send full inputs.
      const { anyOf, ...flat } = entry.inputSchema;
      const validateFlat = validator.getValidator(flat);
      assert.equal(validateFlat({ ...original, ...selection }).valid, true);
      assert.equal(validateFlat(compact).valid, true);
      assert.equal(validate(compact).valid, true);
      assert.equal(validate({ ...compact, agentCutProposals: [] }).valid, false);
      assert.equal(validate({ ...compact, ...original }).valid, false);
      const ref = alternatives!.find(branch => branch.required.includes("planRef"));
      assert.deepEqual(ref?.required, ["projectId", "planRef", "planDigest", ...(operation.endsWith("cut") ? ["candidateIndex"] : [])]);
      assert.deepEqual(Object.keys(buildExampleCall(entry).arguments).sort(), [...ref!.required].sort());
      assert.deepEqual(entry.inputSchema.required, ref!.required.filter(key => key !== "planRef"));
      assert.ok(JSON.stringify(entry.inputSchema).length < 1.25 * JSON.stringify(tool("headless.decision.plan").inputSchema).length);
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

test("decision references are immutable, bounded, one-use and fail on restart or another session", async () => {
  const { DecisionPlanReferences } = await import("../../../apps/mcp-server/src/decision-plan-references.js");
  let time = 0;
  const refs = new DecisionPlanReferences(() => time);
  const input = { projectId: "p", caption: { style: "initial" } } as Parameters<typeof refs.issue>[0];
  const first = refs.issue(input, "digest")!;
  input.caption.style = "changed";
  const selected = { projectId: "p", planRef: first };
  assert.throws(() => new DecisionPlanReferences().resolve(selected, "digest"), /STALE_DECISION_PLAN/);
  assert.equal(refs.resolve(selected, "digest").caption.style, "initial");
  assert.throws(() => refs.resolve(selected, "digest"), /STALE_DECISION_PLAN/);
  const expiring = refs.issue(input, "digest")!;
  time += 600_000;
  assert.throws(() => refs.resolve({ ...selected, planRef: expiring }, "digest"), /STALE_DECISION_PLAN/);
  const oldest = refs.issue(input, "digest")!;
  for (let i = 0; i < 64; i++) refs.issue(input, "digest");
  assert.throws(() => refs.resolve({ ...selected, planRef: oldest }, "digest"), /STALE_DECISION_PLAN/);
  assert.equal(refs.issue({ ...input, projectId: "x".repeat(65536) }, "digest"), undefined);
});

test("saved discovery sessions rescore without a model, retain failed attempts and reject inconsistent evidence", async (t) => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { tasks, thresholds, scoreSavedSessions } = await import("../../../scripts/evaluation/discovery.js");
  const dir = await mkdtemp(join(tmpdir(), "framekit-sessions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (name: string, value: unknown) => writeFile(join(dir, name + ".json"), JSON.stringify(value));
  const settings = { model: "fixture", seed: 7, client: "client", prompt: "fixture" };
  const identity = ["a".repeat(40), "b".repeat(40)];
  await save("protocol", { settings, identity, thresholds });
  for (const [index, side] of ["baseline", "candidate"].entries()) {
    const trials = tasks.map(task => ({ id: task.id, completed: true, calls: task.paths[0]!.map(tool =>
      ({ tool, valid: true, unauthorizedMutation: false, nativeConnection: false })) }));
    if (index) trials[0]!.calls.unshift({ ...trials[0]!.calls[0]!, valid: false });
    await save(side, { schemaVersion: 1, commit: identity[index], settings, trials });
    for (const trial of trials) await save(side + "-" + trial.id, { trial, proof: {
      connections: 0, bytes: ["a".repeat(64)], evidence: trial.calls.map(({ tool, valid }) => ({ tool, valid, dispatched: valid })),
    } });
  }
  const report = await scoreSavedSessions(dir);
  assert.equal(report.baseline.unaided, 14);
  assert.equal(report.candidate.unaided, 13);
  assert.equal(report.candidate.recovered, 1);
  assert.equal(report.candidate.invalid, 1);
  assert.equal(report.candidate.passed, false);
  await save("candidate-create", { trial: {}, proof: {} });
  await assert.rejects(scoreSavedSessions(dir));
  await rm(join(dir, "candidate-create.json"));
  await assert.rejects(scoreSavedSessions(dir), /ENOENT/);
});
