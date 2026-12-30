import assert from "node:assert/strict";

function frames(time) {
  assert.equal(time.timescale, "24");
  const value = Number(time.value);
  assert.ok(Number.isSafeInteger(value) && value >= 0 && String(value) === time.value);
  return value;
}

// Only the silent 24 fps fixtures have a shared representation. The toy store
// records a marker's absolute frame on the owning occurrence, without its name.
export function checkSilentReadback(trial, { project, resources, sequence }, fixture, operation) {
  assert.ok(fixture === "micro" || fixture === "silent-680");
  assert.ok(operation === "marker" || operation === "trim");
  assert.equal(trial.fixtureId, fixture);
  assert.equal(trial.operation, operation === "trim" ? "trim-one-frame" : operation);
  assert.equal(trial.status, "verified-toy");
  const fingerprint = /^[a-f0-9]{64}$/;
  assert.match(trial.baselineRevision, fingerprint);
  assert.match(trial.siblingsBefore?.adjacent, fingerprint);
  assert.match(trial.siblingsBefore?.unrelated, fingerprint);
  assert.equal(trial.originalAfter, trial.baselineRevision);
  assert.deepEqual(trial.siblingsAfter, trial.siblingsBefore);
  assert.deepEqual(trial.cloneSiblings, trial.siblingsBefore);
  assert.equal(frames(sequence.frameDuration), 1);
  assert.equal(resources.length, 1);
  assert.ok(sequence.markers.length <= 1);
  const marker = sequence.markers.length ? frames(sequence.markers[0].startTime) : null;
  const rows = sequence.occurrences.map(clip => {
    assert.equal(clip.track, 0);
    assert.equal(clip.role, "video");
    assert.equal(clip.mediaId, resources[0].id);
    const sourceIn = frames(clip.sourceStartTime);
    const startFrame = frames(clip.startTime);
    const duration = frames(clip.durationTime);
    const endFrame = startFrame + duration;
    return {
      project: project.id, occurrenceId: clip.id, sourceDigest: resources[0].sourceDigest,
      sourceIn, sourceOut: sourceIn + duration, startFrame, endFrame,
      marker: marker !== null && marker >= startFrame && marker < endFrame ? marker : null,
    };
  });
  assert.equal(rows.filter(row => row.marker !== null).length, sequence.markers.length);
  assert.equal(rows.at(-1).endFrame, frames(sequence.durationTime));
  assert.deepEqual(trial.observed, rows);
}
