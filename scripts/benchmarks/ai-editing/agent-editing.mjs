// Local v1 evaluator. Keep the manifest and run records outside the agent's
// workspace. Only the projection returned by agentPrompt crosses that boundary.
function requireField(valid, field) {
  if (!valid) throw new TypeError(`Invalid agent editing ${field}`);
}

function validateShot(shot, inputs) {
  // Half-open source-frame interval at the input's native frame rate.
  requireField(inputs.includes(shot.input) && Number.isSafeInteger(shot.start)
    && shot.start >= 0 && Number.isSafeInteger(shot.end) && shot.end > shot.start, 'shot');
}

function validateCase({ version, caseId, revision, brief, inputs, hidden }) {
  requireField(version === 1, 'version');
  requireField(typeof caseId === 'string' && caseId.trim()
    && Number.isSafeInteger(revision) && revision > 0, 'case identity');
  requireField(typeof brief === 'string' && brief.trim(), 'brief');
  requireField(Array.isArray(inputs) && inputs.length && new Set(inputs).size === inputs.length, 'inputs');
  for (const id of inputs) requireField(typeof id === 'string' && /^clip-[0-9]+$/.test(id), 'input ID');

  // Each position requires one exact match from its nonempty alternatives.
  requireField(Array.isArray(hidden.shots) && hidden.shots.length, 'required shots');
  for (const choices of hidden.shots) {
    requireField(Array.isArray(choices) && choices.length, 'alternatives');
    for (const shot of choices) validateShot(shot, inputs);
  }
  requireField(Array.isArray(hidden.failures) && hidden.failures.length
    && new Set(hidden.failures).size === hidden.failures.length, 'failure states');
  for (const state of hidden.failures) {
    requireField(['timeout', 'tool-error', 'no-output'].includes(state), 'failure state');
  }
}

export function agentPrompt(manifest) {
  validateCase(manifest);
  return { brief: manifest.brief, inputs: [...manifest.inputs] };
}

function evaluate(manifest, run) {
  const { caseId, revision, inputs, hidden } = manifest;
  const { mode, state, shots, interventions, firstPass } = run;
  requireField(run.caseId === caseId && run.revision === revision, 'run identity');
  requireField(['scripted', 'unaided', 'rescued'].includes(mode), 'mode');
  requireField(interventions === null || (Number.isSafeInteger(interventions)
    && interventions >= 0 && (mode === 'rescued' ? interventions > 0 : interventions === 0)), 'interventions');
  requireField([null, 'approved', 'rejected'].includes(firstPass), 'initial review');
  requireField(Array.isArray(shots), 'output shots');
  if (state !== 'submitted') {
    requireField(hidden.failures.includes(state) && shots.length === 0, 'terminal failure');
    return { mode, outcome: state, matched: null };
  }

  requireField(shots.length > 0, 'submission');
  for (const shot of shots) validateShot(shot, inputs);
  const matched = hidden.shots.filter((choices, index) => {
    const actual = shots[index];
    return actual && choices.some(({ input, start, end }) =>
      actual.input === input && actual.start === start && actual.end === end);
  }).length;
  const complete = matched === hidden.shots.length && shots.length === matched;
  return { mode, outcome: complete ? 'complete' : 'mismatch', matched };
}

function ratio(numerator, denominator) {
  return { numerator, denominator, value: denominator ? numerator / denominator : null };
}

// Supply one record per attempted trial, including failures. Count manual
// corrections across the trial, and retain the original review after rescue.
// Null means unobserved. Never infer editorial approval from technical success.
export function scoreRuns(manifest, runs) {
  validateCase(manifest);
  requireField(Array.isArray(runs), 'trials');
  const technical = Array.from(runs, run => {
    requireField(run != null, 'trial');
    return evaluate(manifest, run);
  });
  const observed = runs.filter(run => run.interventions !== null);
  const reviewed = runs.filter(run => run.firstPass !== null);
  return {
    version: manifest.version,
    caseId: manifest.caseId,
    revision: manifest.revision,
    technical,
    completion: ratio(technical.filter(row => row.outcome === 'complete').length, runs.length),
    interventionsPerRun: ratio(observed.reduce((sum, run) => sum + run.interventions, 0), observed.length),
    human: {
      firstPassApproval: ratio(reviewed.filter(run => run.firstPass === 'approved').length, reviewed.length),
    },
  };
}
