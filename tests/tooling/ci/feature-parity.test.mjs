import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessParity, included, requireOrigin } from '../../../scripts/release/feature-parity.mjs';

const identity = { version: '0.3.5', commit: 'a'.repeat(40), tree: 'b'.repeat(40), sha256: 'c'.repeat(64), platform: 'darwin-arm64' };
const visual = 'apps/mcp-server/runtime/local-visual-backend.py';
const expected = { ...identity, modules: [visual], changes: [{ head: 'd'.repeat(40) }] };
const smoke = { isolated: true, registered: true, analysis: true, visualReview: true, planning: true };
const observed = { ...identity, files: [visual], included: [true], smoke };
const qa = { ...identity, issue: 1290, unaided: 'PASS', delivery: 'PASS', noVision: 'PASS' };
const control = { expected, observed, qa };

test('capability promotion requires fresh evidence for the exact candidate', () => {
  assert.deepEqual(assessParity(control), { status: 'PASS', differences: [] });
  assert.equal(assessParity({ ...control, published: { ...observed, authenticated: true } }).status, 'PASS');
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
