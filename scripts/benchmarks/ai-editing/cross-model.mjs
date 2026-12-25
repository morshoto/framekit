import assert from 'node:assert/strict';

// Order maps opaque filenames to the same content in each arm.
export function present(inputs, order) {
  assert.deepEqual(order.toSorted((a, b) => a - b), inputs.map((_, i) => i));
  return order.map((index, i) => {
    const { frames, observations } = inputs[index];
    return { file: 'clip-' + (i + 1) + '.mp4', frames, observations };
  });
}

export function resolveShots(inputs, order, plan) {
  const view = present(inputs, order);
  assert.ok(Array.isArray(plan) && plan.length > 0);
  return plan.map(({ file, start, end }) => {
    const index = view.findIndex(item => item.file === file);
    assert.ok(index >= 0 && Number.isSafeInteger(start) && Number.isSafeInteger(end)
      && start >= 0 && end > start && end <= view[index].frames);
    return { id: inputs[order[index]].id, start, end };
  });
}

// Match ordered actions by overlap in half-open 24 fps source intervals.
export function score({ frames: [min, max], groups }, shots, decodedFrames) {
  if (decodedFrames < min || decodedFrames > max
    || decodedFrames !== shots.reduce((sum, shot) => sum + shot.end - shot.start, 0)) return false;
  let next = 0;
  for (const shot of shots) {
    if (groups[next]?.some(([id, start, end, required]) => shot.id === id
      && Math.min(shot.end, end) - Math.max(shot.start, start) >= required)) next++;
  }
  return next === groups.length;
}

export function summarize(trials) {
  assert.ok(trials.every(trial => trial.first));
  return Object.fromEntries(['first', 'revision', 'human'].map(stage => {
    const rows = trials.map(trial => trial[stage]).filter(Boolean);
    for (const row of rows) {
      assert.ok(['pass', 'mismatch', 'timeout', 'failed'].includes(row.state));
      assert.ok(row.review == null || (row.state === 'pass' && ['approved', 'rejected'].includes(row.review)));
      assert.ok(stage === 'human' ? Number.isSafeInteger(row.interventions) && row.interventions > 0
        : (row.interventions ?? 0) === 0);
    }
    return [stage, {
      attempted: rows.length,
      technical: rows.filter(row => row.state === 'pass').length,
      accepted: rows.filter(row => row.review === 'approved').length,
      pending: rows.filter(row => row.state === 'pass' && row.review == null).length,
      interventions: rows.reduce((sum, row) => sum + (row.interventions ?? 0), 0),
    }];
  }));
}

// One model, one build. A missing observation is different from a measured zero.
export function report(trials) {
  const matrix = ['coffee', 'speech'].flatMap(task =>
    ['original', 'shuffled'].map(order => [task, order]));
  assert.equal(trials.length, matrix.length);
  for (const [task, order] of matrix) {
    assert.ok(trials.some(row => row.task === task && row.order === order && row.first && row.revision));
  }
  const result = summarize(trials);
  for (const [stage, totals] of Object.entries(result)) {
    const rows = trials.map(trial => trial[stage]).filter(Boolean);
    totals.failed = rows.filter(row => ['failed', 'timeout'].includes(row.state)).length;
    totals.mismatched = rows.filter(row => row.state === 'mismatch').length;
    for (const field of ['elapsedMs', 'peakRssKiB', 'inputTokens', 'outputTokens', 'costUsdMicros']) {
      const values = rows.map(row => row[field]);
      assert.ok(values.every(value => value == null || (Number.isSafeInteger(value) && value >= 0)));
      totals[field] = !values.length || values.includes(null) || values.includes(undefined) ? null
        : field === 'peakRssKiB' ? Math.max(...values) : values.reduce((a, b) => a + b, 0);
    }
  }
  return result;
}
