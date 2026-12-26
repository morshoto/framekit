// Fixed, synthetic trust root. Never treat a caller's matching pair as proof.
export const scope = Object.freeze({
  searchV2Fingerprint: 'a'.repeat(64),
  publishV3Fingerprint: 'b'.repeat(64),
  job: 'fixture-job',
  xmlDigest: 'd'.repeat(64),
  manifestDigest: 'c'.repeat(64), // B binds XML and ordered media to this manifest
  destination: 'file:///fixture/FirstLight.fcpbundle',
  parent: 'volume-1/inode-2',
  event: 'Morning Ritual',
  project: 'First Light',
  builds: 'fixture-mcp-extension-editor',
  focus: 'fixture-console',
  readback: 'fixture-baseline',
  epoch: 'boot-2/window-7',
});

export const writers = Object.freeze([
  'legacy-mcp', 'restored-client', 'accepted-delegate', 'system-events',
  'running-interpreter', 'document-open', 'bridge', 'path-writer',
]);

export const proof = Object.freeze({
  scope, from: 10, until: 20, continuous: true,
  coverage: Object.freeze(Object.fromEntries(writers.map(writer => [writer, 'fenced']))),
});

// Logical ticks in one boot. A match only enables the fake receiver.
export function decide(request, evidence, tick) {
  const missingEvidence = [];
  for (const [key, expected] of Object.entries(scope)) {
    if (request?.[key] !== expected || evidence?.scope?.[key] !== expected) {
      missingEvidence.push(key);
    }
  }
  const current = Number.isSafeInteger(tick) && evidence?.from === proof.from &&
    evidence.until === proof.until && tick >= evidence.from && tick < evidence.until;
  if (!current) missingEvidence.push('validity');
  if (evidence?.continuous !== true) missingEvidence.push('continuous-enforcement');
  const uncoveredWriters = writers.filter(writer => evidence?.coverage?.[writer] !== 'fenced');
  for (const name of Object.keys(evidence?.coverage ?? {})) {
    if (!writers.includes(name)) uncoveredWriters.push(name);
  }
  const valid = !missingEvidence.length && !uncoveredWriters.length;
  return {
    version: 1, nativeEligible: false, historicalClearance: 'retain-both',
    eligibility: valid ? 'simulation-only' : 'blocked',
    expectedScope: scope,
    enforcement: { epoch: scope.epoch, from: proof.from, until: proof.until, valid },
    missingEvidence, uncoveredWriters,
    permittedNextActions: valid ? ['inspect', 'prepare-offline', 'simulate'] : ['inspect', 'prepare-offline'],
  };
}
