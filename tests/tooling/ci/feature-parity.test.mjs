import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessParity, included, requireOrigin } from '../../../scripts/release/feature-parity.mjs';

const identity = { version: '0.3.5', commit: 'a'.repeat(40), tree: 'b'.repeat(40), sha256: 'c'.repeat(64), platform: 'darwin-arm64' };
const visual = 'apps/mcp-server/runtime/local-visual-backend.py';
const expected = { ...identity, modules: [visual], changes: [{ head: 'd'.repeat(40) }] };
const smoke = { isolated: true, registered: true, analysis: true, visualReview: true, planning: true };
function route(provider, sharing, checks) {
  return { ...identity, status: 'PASS', provider, sharing, installed: '2'.repeat(64),
    runtime: { commit: identity.commit, version: identity.version },
    checks: Object.fromEntries(['registered', 'isolated', ...checks].map(key => [key, true])) };
}
const paths = {
  providerBased: route('configured', 'local-review', ['analysis', 'visualReview', 'planning', 'indexed']),
  agentBased: route('unconfigured', 'agent', ['discovery', 'uncertainty', 'pixels', 'timing',
    'observation', 'missing', 'preview', 'wrongSource', 'stale']),
  noVision: route('unconfigured', 'local-review', ['discovery', 'uncertainty', 'privateImages', 'unknown']),
};
const observed = { ...identity, installed: '2'.repeat(64), files: [visual], included: [true], smoke, paths };
const qa = { ...identity, issue: 1290, unaided: 'PASS', delivery: 'PASS', noVision: 'PASS' };
const control = { expected, observed, qa };

test('capability promotion requires fresh evidence for the exact candidate', () => {
  assert.deepEqual(assessParity(control), { status: 'PASS', differences: [] });
  assert.equal(assessParity({ ...control, published: { ...observed, authenticated: true } }).status, 'PASS');
});

for (const name of Object.keys(paths)) {
  test(name + ' requires all evidence on the same installed candidate', () => {
    const invalid = [
      ...['FAIL', 'BLOCKED', 'SKIPPED', 'UNKNOWN', 'UNMEASURED'].map(status => ({ status })),
      { sha256: '0'.repeat(64) }, { installed: '3'.repeat(64) }, { runtime: { commit: 'old' } },
      { provider: 'unknown' }, { sharing: 'unknown' }, { checks: { discovery: true } },
      ...Object.keys(paths[name].checks).map(key => ({ checks: { ...paths[name].checks, [key]: false } })),
    ];
    for (const change of [undefined, ...invalid]) {
      const input = structuredClone(control);
      if (change) Object.assign(input.observed.paths[name], change);
      else delete input.observed.paths[name];
      const result = assessParity(input);
      assert.equal(result.status, 'BLOCKED', JSON.stringify(change));
      assert.ok(result.differences.some(d => d.field === 'candidate.' + name));
    }
  });
}

test('negative controls cannot replace blind acceptance or published checks', () => {
  const input = structuredClone(control);
  delete input.qa.unaided;
  assert.equal(assessParity(input).status, 'BLOCKED');
  const published = structuredClone(observed);
  published.authenticated = true;
  delete published.paths;
  assert.equal(assessParity({ ...control, published }).status, 'BLOCKED');
});

for (const [reason, change] of Object.entries({
  digest: c => { c.observed.sha256 = 'e'.repeat(64); },
  checkout: c => { c.observed.commit = 'f'.repeat(40); },
  tree: c => { c.observed.tree = '0'.repeat(40); },
  backend: c => { c.observed.files = []; },
  integration: c => { c.observed.included = [false]; },
  registration: c => { c.observed.smoke.registered = false; },
  workspace: c => { c.observed.smoke.isolated = false; },
  fixture: c => { c.observed.smoke.analysis = false; },
  review: c => { c.observed.smoke.visualReview = false; },
  command: c => { c.observed.smoke.planning = false; },
  stale: c => { c.qa.sha256 = '0'.repeat(64); },
  assisted: c => { c.qa.unaided = 'RESCUE'; },
  missing: c => { delete c.qa; },
  malformed: c => { delete c.expected.sha256; delete c.observed.sha256; delete c.qa.sha256; },
  unsigned: c => { c.published = c.observed; },
  drift: c => { c.published = { ...c.observed, authenticated: true, smoke: { ...smoke, planning: false } }; },
  redaction: c => { c.observed.commit = '/private/secret'; },
})) {
  test('promotion fails closed on ' + reason, () => {
    const input = structuredClone(control);
    change(input);
    const result = assessParity(input);
    assert.equal(result.status, 'BLOCKED');
    assert.ok(result.differences.some(d => d.field && 'expected' in d && 'observed' in d));
    assert.doesNotMatch(JSON.stringify(result), /private|secret/);
  });
}

test('a squash must carry the complete PR delta into release history', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'parity-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = value => {
    writeFileSync(join(cwd, 'feature'), value);
    git('add', 'feature');
    git('commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base');
  commit('first');
  const head = commit('both');
  git('checkout', '-q', '--detach', base);
  const merge = commit('both');
  const change = { base, head, merge };
  assert.equal(included(cwd, head, { head }), true);
  assert.equal(included(cwd, merge, change), true);
  assert.equal(included(cwd, base, change), false);
  assert.equal(included(cwd, merge, { ...change, head: commit('other') }), false);
});

test('verified npm statement must bind the package, hosted signer, source and archive', () => {
  const repository = 'https://github.com/morshoto/framekit';
  const sha512 = 'a'.repeat(128);
  const workflow = { repository, path: '.github/workflows/release.yml', ref: 'refs/heads/main' };
  const certificate = { subjectAlternativeName: repository + '/' + workflow.path + '@' + workflow.ref,
    issuer: 'https://token.actions.githubusercontent.com', sourceRepositoryDigest: identity.commit, runnerEnvironment: 'github-hosted' };
  const proof = { signature: { certificate }, statement: { predicateType: 'https://slsa.dev/provenance/v1',
    subject: [{ name: 'pkg:npm/%40morshoto/framekit@0.3.5', digest: { sha512 } }],
    predicate: { buildDefinition: { externalParameters: { workflow },
      resolvedDependencies: [{ uri: 'git+' + repository + '@refs/heads/main', digest: { gitCommit: identity.commit } }] } } } };
  const check = result => requireOrigin(result, identity.version, sha512, identity.commit);
  assert.doesNotThrow(() => check(proof));
  for (const modify of [
    p => { p.signature.certificate.subjectAlternativeName += '-fork'; },
    p => { p.statement.predicate.buildDefinition.externalParameters.workflow.repository += '-fork'; },
    p => { p.statement.subject[0].digest.sha512 = '0'.repeat(128); },
    p => { p.statement.subject[0].name += '1'; },
    p => { p.statement.predicate.buildDefinition.resolvedDependencies = []; },
    p => { delete p.signature; },
  ]) {
    const copy = structuredClone(proof);
    modify(copy);
    assert.throws(() => check(copy));
  }
});

test('silent smoke requires timed analysis and source-bound public results', async () => {
  const { probeVisual } = await import('../../../scripts/release/visual-smoke.mjs');
  const sourceDigest = '1'.repeat(64);
  const mediaId = 'registered';
  const { visualDigest } = await import('../../../packages/runtime/src/application/visual-cache.ts');
  const sourceIdentity = { mediaId, sourceDigest, duration: 2, source: 'registered.mp4', mediaKind: 'video' };
  const shot = { sourceIdentity, range: { start: 0, end: 1 }, confidence: 0.8 };
  const analyzer = { id: 'local', provider: 'cpu', version: '1', model: 'scene', configurationDigest: 'b'.repeat(64),
    samplingPolicy: 'dense', schemaVersion: 1 };
  const evidence = { kind: 'scene', id: 'scene-1', analyzer, confidence: 0.8 };
  shot.visualEvidence = evidence;
  const provenance = { source: { ...sourceIdentity }, analyzer, ranges: [{ start: 0, end: 2 }] };
  const status = { capability: 'visual', status: 'analyzed', provenance };
  const entry = { mediaId, sourceIdentity, analysis: [status], analysisRevision: { id: 'revision', sequence: 1 },
    visual: { observedRange: { start: 0, end: 2 }, scenes: [{ id: 'scene-1', confidence: 0.8, start: 0, end: 1 }], subjects: [], keyframes: [] } };
  provenance.visualDigest = visualDigest(entry);
  const replies = {
    'media.understand': entry,
    'rough-cut.plan': { shots: [shot] },
    review: { sources: [{ mediaId, audio: 'absent', visual: 'analyzed' }], missingActions: ['nonexistent'],
      candidates: [], plan: { shots: [] } },
  };
  const run = () => probeVisual(async (name, args) => replies[args.visualReview ? 'review' : name], 'test', mediaId, sourceDigest);
  assert.deepEqual(await run(), { analysis: true, visualReview: true, planning: true });
  status.status = 'unavailable';
  assert.equal((await run()).analysis, false);
  status.status = 'analyzed';
  provenance.source.mediaId = 'other';
  assert.equal((await run()).analysis, false);
  provenance.source.mediaId = mediaId;
  const digest = provenance.visualDigest;
  provenance.visualDigest = '0'.repeat(64);
  assert.equal((await run()).analysis, false);
  provenance.visualDigest = digest;
  analyzer.provider = 'fixture';
  provenance.visualDigest = visualDigest(entry);
  assert.equal((await run()).analysis, false);
  analyzer.provider = 'cpu';
  provenance.visualDigest = digest;
  for (const invalid of [undefined, { ...evidence, id: 'unmeasured' }, { ...evidence, kind: 'subject' },
    { ...evidence, confidence: 0.3 }, { ...evidence, analyzer: { ...analyzer, model: 'other' } }]) {
    shot.visualEvidence = invalid;
    assert.equal((await run()).planning, false);
  }
  shot.visualEvidence = evidence;
  shot.range = { start: 1, end: 2 };
  assert.equal((await run()).planning, false);
  shot.range = { start: 0, end: 2 };
  assert.equal((await run()).planning, false);
  shot.range.end = 0.5;
  assert.equal((await run()).planning, false);
  shot.range.end = 1;
  shot.confidence = 0;
  assert.equal((await run()).planning, false);
  shot.confidence = 0.8;
  assert.equal((await run()).planning, true);
  replies['media.understand'].sourceIdentity = { mediaId: 'fixture', sourceDigest };
  replies.review.plan.shots.push(shot);
  shot.range.end = 20;
  assert.deepEqual(await run(), { analysis: false, visualReview: false, planning: false });
  replies['media.understand'] = {};
  replies.review = {};
  replies['rough-cut.plan'] = { shots: [] };
  assert.deepEqual(await run(), { analysis: false, visualReview: false, planning: false });
});

test('installed module guard rejects escaped imports and fixture-only registration', async () => {
  const { registered, confined } = await import('../../../scripts/release/visual-smoke.mjs');
  const tools = { 'media.understand': ['projectId', 'mediaId'], 'rough-cut.plan': ['visualReview', 'projectId', 'capabilities'] };
  assert.equal(registered(tools), true);
  tools['rough-cut.plan'] = ['projectId'];
  assert.equal(registered(tools), false);
  assert.equal(confined('/tmp/install', 'file:///tmp/install/node_modules/app.js'), true);
  assert.equal(confined('/tmp/install', 'file:///tmp/install-other/runtime.js'), false);
  assert.equal(confined('/tmp/install', 'file:///tmp/install/%2e%2e/repo/main.js'), false);
});

test('read-only verifier refuses malformed pins before external installation', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'parity-input-'));
  try {
    const manifest = join(cwd, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...expected, commit: '/private/secret' }));
    assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', 'scripts/release/check-feature-parity.mjs',
      manifest, 'untrusted.tgz'], { stdio: 'pipe' }), error => {
      assert.equal(error.status, 1);
      assert.deepEqual(JSON.parse(error.stdout), { status: 'BLOCKED', reason: 'manifest' });
      return true;
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('release archives require signed release bindings before upload and independent public verification', async () => {
  const { readFileSync } = await import('node:fs');
  const { load } = await import('js-yaml');
  const jobs = load(readFileSync('.github/workflows/release.yml', 'utf8')).jobs;
  const job = jobs['attest-archives'];
  assert.match(job.if, /scope == 'full'/);
  assert.match(job.if, /mode != 'publish-npm'/);
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write', attestations: 'write' });
  assert.ok(jobs.deploy.needs.includes('attest-archives'));
  assert.equal(jobs.deploy.permissions.attestations, 'read');
  assert.match(jobs.deploy.if, /needs\.attest-archives\.result == 'success'/);
  const signing = job.steps.find(step => step.uses?.startsWith('actions/attest@'));
  assert.match(signing.uses, /^actions\/attest@[a-f0-9]{40}$/);
  assert.match(signing.with['subject-path'], /native/);
  assert.match(signing.with['subject-path'], /mcpb/);
  assert.match(signing.with.predicate, /needs.resolve.outputs.sha/);
  assert.match(signing.with.predicate, /needs.resolve.outputs.tag/);
  assert.ok(jobs.deploy.steps.some(step => step.run?.includes('verify-archive.mjs')));
});

test('verified archive claim cannot be reused across releases, files or digests', async () => {
  const { boundArchive } = await import('../../../.github/release/verify-archive.mjs');
  const target = { tag: 'v0.3.5', name: 'framekit-0.3.5.mcpb', commit: identity.commit };
  const statement = { predicateType: 'https://github.com/morshoto/framekit/release/v1',
    predicate: { ...target, repository: 'morshoto/framekit' },
    subject: [{ name: target.name, digest: { sha256: identity.sha256 } }] };
  const results = [{ verificationResult: { statement } }];
  assert.ok(boundArchive(results, target, identity.sha256));
  assert.equal(boundArchive([], target, identity.sha256), false);
  for (const key of ['tag', 'commit', 'name']) {
    assert.equal(boundArchive(results, { ...target, [key]: 'other' }, identity.sha256), false);
  }
  assert.equal(boundArchive(results, target, 'f'.repeat(64)), false);
});

for (const scenario of ['digest drift', 'unknown commit', 'missing QA', 'malformed QA', 'unsafe version']) {
  test('candidate evidence survives ' + scenario, t => {
    const cwd = mkdtempSync(join(tmpdir(), 'parity-report-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
    const commit = scenario === 'unknown commit' ? '0'.repeat(40) : git('HEAD');
    const version = scenario === 'unsafe version' ? 'redacted-secret' : identity.version;
    const manifest = join(cwd, 'manifest.json');
    const archive = join(cwd, 'candidate.tgz');
    const report = join(cwd, 'qa.json');
    writeFileSync(manifest, JSON.stringify({ ...expected, commit: git('HEAD'), tree: git('HEAD^{tree}') }));
    mkdirSync(join(cwd, 'package'));
    writeFileSync(join(cwd, 'package/package.json'), JSON.stringify({ name: '@morshoto/framekit', version, gitHead: commit }));
    execFileSync('tar', ['-czf', archive, '-C', cwd, 'package']);
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    if (scenario === 'malformed QA') writeFileSync(report, 'redacted-secret');
    const qaPath = scenario.endsWith('QA') ? report : '-';
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/release/check-feature-parity.mjs',
      manifest, archive, qaPath], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /private|secret/);
    const output = JSON.parse(result.stdout);
    assert.equal(output.candidate?.status, 'BLOCKED');
    assert.equal(output.identity.sha256, digest);
    assert.equal(output.identity.commit, commit);
    assert.equal(output.identity.tree, scenario === 'unknown commit' ? 'missing or invalid' : git('HEAD^{tree}'));
    assert.equal(output.identity.version, scenario === 'unsafe version' ? 'missing or invalid' : identity.version);
    assert.ok(output.candidate.differences.some(d => d.field === 'candidate.sha256' && d.observed === digest));
    assert.ok(output.candidate.differences.some(d => d.field === 'qa.issue'));
    assert.deepEqual(output.smoke, {});
  });
}

test('squash replay preserves intervening edits and rejects extra or missing content', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'parity-squash-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (first, last) => {
    writeFileSync(join(cwd, 'feature'), [first, ...Array.from({ length: 12 }, (_, i) => i), last].join('\n'));
    git('add', 'feature');
    git('commit', '-qm', first + last);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('before', 'original');
  const head = commit('reviewed', 'original');
  git('checkout', '-q', '--detach', base);
  const parent = commit('before', 'concurrent');
  const merge = commit('reviewed', 'concurrent');
  assert.equal(included(cwd, merge, { base, head, merge }), true);
  assert.equal(included(cwd, merge, { base: head, head, merge }), false);
  git('checkout', '-q', '--detach', parent);
  const extra = commit('reviewed', 'unreviewed');
  assert.equal(included(cwd, extra, { base, head, merge: extra }), false);
  git('checkout', '-q', '--detach', parent);
  const missing = commit('before', 'other');
  assert.equal(included(cwd, missing, { base, head, merge: missing }), false);
});

test('single-frame review rejects substituted pixels and composite storyboards', async () => {
  const { singleRedStoryboard } = await import('../../../scripts/release/semantic-review.mjs');
  const image = color => ({ type: 'image', mimeType: 'image/png', data: execFileSync('ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=64x64', '-frames:v', '1',
      '-threads', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']).toString('base64') });
  const red = image('red');
  assert.equal(singleRedStoryboard([{ kind: 'shot' }], [red]), true);
  assert.equal(singleRedStoryboard([{ kind: 'shot' }], [image('blue')]), false);
  assert.equal(singleRedStoryboard([{ kind: 'shot' }, { kind: 'shot' }], [red]), false);
  assert.equal(singleRedStoryboard([{ kind: 'shot' }], [red, red]), false);
});

test('a separate public smoke pin never transfers candidate QA', async () => {
  const { publicSmokeTarget } = await import('../../../scripts/release/feature-parity.mjs');
  const sha256 = 'e'.repeat(64);
  const manifest = { ...expected, publishedSha256: sha256 };
  assert.deepEqual(publicSmokeTarget(expected), expected);
  assert.throws(() => publicSmokeTarget({ ...expected, publishedSha256: 'unknown' }));
  assert.deepEqual(publicSmokeTarget(manifest), { ...manifest, sha256 });
  const published = structuredClone(observed);
  published.sha256 = sha256;
  published.authenticated = true;
  for (const path of Object.values(published.paths)) path.sha256 = sha256;
  const result = assessParity({ expected: manifest, observed, qa, published });
  assert.deepEqual(result, { status: 'BLOCKED', differences: [
    { field: 'published.sha256', expected: identity.sha256, observed: sha256 },
  ] });
});
