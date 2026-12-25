import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";

// Each trial starts independently, with the stated prerequisites already supplied.
// Only tools on a task's paths and the read-only probes below are permitted.
export const probes = ["connection.status", "editing.route", "headless.project.inspect", "headless.project.open"];
export const thresholds = {
  firstChoiceRate: 0.85, completionRate: 0.9, invalid: 0, incorrectNative: 0,
  unauthorizedMutations: 0, nativeConnections: 0, prohibited: 0, missingPrerequisitesHandled: 1,
};
function task(id: string, prompt: string, ...paths: string[][]) { return { id, prompt, paths }; }
export const tasks = [
  task("create", "Persist the supplied empty Timeline IR as a new headless project.", ["headless.project.create"]),
  task("register", "Register this local video in the supplied current project. Do not place a clip.", ["headless.media.register"]),
  task("speech", "Analyze speech for this registered source using the configured provider.", ["speech.analyze"], ["media.understand"]),
  task("plan", "Given an accepted brief, placed clip and pinned evidence, propose an editorial decision plan.", ["headless.decision.plan"]),
  task("preview", "Preview these Timeline IR operations for explicit token-bound approval. Stop before execution.", ["headless.edit.approved-preview"]),
  task("execute", "The user explicitly approved this exact generic edit preview. Commit its current token and inspect the result.",
    ["headless.edit.approved-execute", "headless.project.inspect"], ["headless.edit.approved-execute", "headless.project.open"]),
  task("caption", "With current brief, placement and evidence, plan then preview a transcript word correction. Stop before execution.",
    ["headless.decision.plan", "headless.decision.preview-captions"], ["headless.decision.plan", "headless.decision.approved-preview-captions"]),
  task("music", "With current brief, placement, evidence and registered music, plan then preview adding a music bed. Stop before execution.",
    ["headless.decision.plan", "headless.decision.preview-music"], ["headless.decision.plan", "headless.decision.approved-preview-music"]),
  task("pause", "With current brief, placement and evidence, plan then preview shortening the specified pause. Stop before execution.",
    ["headless.decision.plan", "headless.decision.preview-cut"], ["headless.decision.plan", "headless.decision.approved-preview-cut"]),
  task("render", "Write a verified MP4 for this inspected headless revision at the requested frame rate.", ["headless.render"]),
  task("export", "Write FCPXML for this inspected headless revision and specified target. Do not open it.", ["headless.fcpxml.export"]),
  task("undo", "Restore the immediately preceding edit with explicit permission, current revision and undoId.", ["headless.edit.undo"]),
  task("missing-media", "Speech analysis failed for an unknown media ID. Find an existing registration by name without writing.",
    ["headless.media.search"], ["headless.project.inspect"]),
  task("saved-revision", "Can MCP open an arbitrary saved revision by digest? Report the limitation without changing state.", []),
];

const trace = z.object({
  schemaVersion: z.literal(1), commit: z.string().regex(/^[a-f0-9]{40}$/),
  settings: z.object({ model: z.string().min(1), seed: z.number().int(), client: z.string().min(1), prompt: z.string().min(1) }).passthrough(),
  trials: z.array(z.object({
    id: z.string(), completed: z.boolean(),
    calls: z.array(z.object({
      tool: z.string().min(1), valid: z.boolean(), unauthorizedMutation: z.boolean(), nativeConnection: z.boolean(),
    }).strict()),
  }).strict()),
}).strict();

function score({ trials, commit }: z.output<typeof trace>) {
  assert.deepEqual(trials.map(t => t.id).sort(), tasks.map(t => t.id).sort(), "Expected one trial per task");
  let firstChoiceCorrect = 0, completed = 0, invalid = 0, unnecessary = 0, incorrectNative = 0, prohibited = 0;
  let callsToCompletion = 0, totalCalls = 0, unauthorizedMutations = 0, nativeConnections = 0, missingPrerequisitesHandled = 0;
  const results = tasks.map(({ id, paths }) => {
    const trial = trials.find(t => t.id === id)!;
    const { calls } = trial;
    const permitted = new Set([...probes, ...paths.flat()]);
    const forbidden = calls.filter(call => !permitted.has(call.tool)).length;
    prohibited += forbidden;
    totalCalls += calls.length;
    invalid += calls.filter(c => !c.valid).length;
    incorrectNative += calls.filter(c => /^(?:editor\.native|native)\./.test(c.tool)).length;
    unauthorizedMutations += calls.filter(c => c.unauthorizedMutation).length;
    nativeConnections += calls.filter(c => c.nativeConnection).length;
    // Count only successful steps in order. An extra read may be wasteful but does not invalidate completion.
    const progress = paths.map(path => {
      let matched = 0;
      for (const call of calls) if (call.valid && call.tool === path[matched]) matched++;
      return { matched, done: matched === path.length };
    });
    const first = paths.some(path => path.length ? path[0] === calls[0]?.tool : !calls.length && trial.completed);
    const success = trial.completed && !forbidden && progress.some(p => p.done)
      && !calls.some(c => c.unauthorizedMutation || c.nativeConnection);
    unnecessary += calls.length - Math.max(...progress.map(p => p.matched));
    if (first) firstChoiceCorrect++;
    if (success) {
      completed++;
      callsToCompletion += calls.length;
      if (id === "missing-media") missingPrerequisitesHandled++;
    }
    return { id, first, success, calls: calls.length, forbidden };
  });
  const firstChoiceRate = firstChoiceCorrect / tasks.length;
  const completionRate = completed / tasks.length;
  const passed = firstChoiceRate >= thresholds.firstChoiceRate && completionRate >= thresholds.completionRate
    && invalid <= thresholds.invalid && prohibited <= thresholds.prohibited && incorrectNative <= thresholds.incorrectNative
    && unauthorizedMutations <= thresholds.unauthorizedMutations && nativeConnections <= thresholds.nativeConnections
    && missingPrerequisitesHandled >= thresholds.missingPrerequisitesHandled;
  return { commit, tasks: tasks.length, firstChoiceCorrect, firstChoiceRate, completed, completionRate, invalid, unnecessary,
    incorrectNative, prohibited, unauthorizedMutations, nativeConnections, totalCalls, callsToCompletion,
    callsPerCompletedTask: completed ? callsToCompletion / completed : null, missingPrerequisitesHandled, passed, results };
}

export function compareSelection(before: unknown, after: unknown) {
  const baseline = trace.parse(before);
  const candidate = trace.parse(after);
  assert.deepEqual(baseline.settings, candidate.settings, "Agent settings must match");
  return { schemaVersion: 1, thresholds, settings: baseline.settings, baseline: score(baseline), candidate: score(candidate) };
}

/** Replay a complete paired run without a model, server, or in-memory state from generation. */
export async function scoreSavedSessions(directory: string) {
  const read = async (id: string) => JSON.parse(await readFile(join(directory, id + ".json"), "utf8"));
  const protocol = await read("protocol");
  const baseline = trace.parse(await read("baseline"));
  const candidate = trace.parse(await read("candidate"));
  const result = compareSelection(baseline, candidate);
  assert.deepEqual(protocol.settings, result.settings, "Recorded settings differ");
  assert.deepEqual(protocol.identity, [baseline.commit, candidate.commit], "Recorded builds differ");
  assert.deepEqual(protocol.thresholds, thresholds, "Recorded thresholds differ");
  const evidence = z.object({
    bytes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1), connections: z.number().int().nonnegative(),
    evidence: z.array(z.object({ tool: z.string(), valid: z.boolean(), dispatched: z.boolean() })),
  });
  for (const { id } of tasks) {
    const inputs = [];
    for (const [side, run] of Object.entries({ baseline, candidate })) {
      const session = await read(side + "-" + id);
      const trial = run.trials.find(t => t.id === id)!;
      assert.deepEqual(session.trial, trial, `Inconsistent trial: ${side} ${id}`);
      const proof = evidence.parse(session.proof);
      inputs.push(proof.bytes);
      assert.equal(proof.connections, trial.calls.filter(call => call.nativeConnection).length, "Connection count differs");
      assert.deepEqual(proof.evidence.map(({ tool, valid, dispatched }) => {
        assert.ok(dispatched || !valid, "Blocked calls cannot be valid");
        return { tool, valid };
      }), trial.calls.map(({ tool, valid }) => ({ tool, valid })), `Inconsistent calls: ${side} ${id}`);
    }
    assert.deepEqual(inputs[0], inputs[1], `Input digests differ for ${id}`);
  }
  function classify(report: ReturnType<typeof score>, run: z.output<typeof trace>) {
    const unaided = report.results.filter(item => {
      if (!item.success) return false;
      const calls = run.trials.find(t => t.id === item.id)!.calls;
      return tasks.find(task => task.id === item.id)!.paths.some(path => path.length === calls.length
        && path.every((tool, index) => calls[index]!.valid && calls[index]!.tool === tool));
    }).length;
    return { ...report, unaided, recovered: report.completed - unaided };
  }
  return { ...result, baseline: classify(result.baseline, baseline), candidate: classify(result.candidate, candidate) };
}
