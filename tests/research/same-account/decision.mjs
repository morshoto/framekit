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
  return evaluate(scope, request, evidence, tick);
}

// Independently pinned First Light fixture. Changing compiler output requires review.
export const firstLightScope = Object.freeze({
  ...scope,
  builds: JSON.stringify(['fixture-mcp', 'extension', 'editor']),
  searchV2Fingerprint: '81c301cfba9ac521589710a7c8ee9c9c9846ff823f295b371c953fc7b3ad8207',
  publishV3Fingerprint: 'a866a1010cb2c3387aa9a0f8dbcdf062e70e022b444a3b818fcdcf1f11d66731',
  xmlDigest: 'a4024313a325259bd64fe22dc9334bb6a066daaa5f0169abe56c027315b5b676',
  manifestDigest: 'fa917bb924b03406b41cdb700d5095a85aafd8bf1528cf204cecff26fc175366',
  destination: 'file:///fixtures/Review.fcpbundle',
  parent: 'fixture-parent',
});

export const aliasScope = Object.freeze({ ...firstLightScope, job: 'replacement-job' });
export const secondScope = Object.freeze({
  ...firstLightScope, job: 'independent-job', destination: 'file:///fixtures/Second.fcpbundle',
  xmlDigest: '8db2666e03ea6b93f5f86116b34e028ac0e7607993e6f69a0fdbede5368b0397',
  manifestDigest: '77ba7e91810356ce2fc8dfc78d6725ffd27fe7ac9689080718a413c8c67378ca',
});

export function decideFirstLight(request, evidence, tick) {
  const expected = [firstLightScope, aliasScope, secondScope].find(scope => scope.job === request?.job);
  return evaluate(expected ?? firstLightScope, request, evidence, tick);
}

function evaluate(scope, request, evidence, tick) {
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
