import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertIsolated, verifyAncestry } from '../../../.github/release/ancestry.mjs';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const cutoff = '8704300c3fb4ce4158d77b2fa1fc8f9d9fb9db6d';
const pin = { sha, tree };
const rules = ['deletion', 'non_fast_forward', 'required_linear_history', 'pull_request', 'required_status_checks'].map(type => ({ type, ruleset_id: 20905528 }));
rules[3].parameters = { allowed_merge_methods: ['squash'] };
rules[4].parameters = {
  strict_required_status_checks_policy: true,
  required_status_checks: ['Lint / static checks', 'Unit / integration tests', 'Swift type-check', 'CodeQL PR policy', 'CI passed']
    .map(context => ({ context, integration_id: 15368 })),
};
const evidence = { sha, tree, base: cutoff, branch: sha, rules, main: rules, history: sha + ' ' + cutoff };

test('isolation requires an immutable pin, protected tip and exact divergence point', () => {
  assert.doesNotThrow(() => assertIsolated(pin, evidence));
  for (const key of ['sha', 'tree', 'base', 'branch']) {
    assert.throws(() => assertIsolated(pin, { ...evidence, [key]: 'c'.repeat(40) }));
  }
  for (const rule of rules) {
    assert.throws(() => assertIsolated(pin, { ...evidence, rules: rules.filter(r => r !== rule) }));
  }
  const backport = 'd'.repeat(40);
  const patched = { ...evidence, history: sha + ' ' + backport + '\n' + backport + ' ' + cutoff };
  assert.doesNotThrow(() => assertIsolated({ ...pin, backport }, patched));
  assert.throws(() => assertIsolated(pin, patched));
  for (const weaken of [
    r => r[0].ruleset_id++,
    r => r[3].parameters.allowed_merge_methods.push('merge'),
    r => r[4].parameters.strict_required_status_checks_policy = false,
    r => r[4].parameters.required_status_checks.pop(),
    r => r[4].parameters.required_status_checks[0].integration_id++,
  ]) {
    const changed = structuredClone(rules);
    weaken(changed);
    for (const side of ['main', 'rules']) assert.throws(() => assertIsolated(pin, { ...evidence, [side]: changed }));
  }
  assert.throws(() => verifyAncestry('v0.3.5', sha), /not authorized/);
});

test('isolation suspends the entire push trigger including plan writes', () => {
  const workflow = readFileSync('.github/workflows/release-check.yml', 'utf8');
  assert.doesNotMatch(workflow, /^ +push:/m);
  assert.match(workflow, /^ +pull_request:/m);
});

test('even a stale push cannot apply the isolated tag through plan validation', async () => {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, ['.github/release/scope.mjs', 'plan'], {
    encoding: 'utf8',
    env: { GITHUB_SHA: sha, TAGPR_PLAN: JSON.stringify({ tag: 'v0.3.5', commit_sha: sha }) },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Isolated tag requires manual preparation/);
});

test('automatic selection stops on isolated validation failures before considering another draft', async t => {
  const { default: processes } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { resolveRelease } = await import('../../../.github/release/target.mjs');
  for (const status of [1, 128]) {
    const failure = Object.assign(new Error('isolated rules unavailable'), { status });
    const mock = t.mock.method(processes, 'execFileSync', (cmd, args) => {
      if (cmd === 'gh') return JSON.stringify([[{ tag_name: 'v0.3.5', draft: true }, { tag_name: 'v0.3.4', draft: true }]]);
      if (args.at(-1) === 'refs/tags/v0.3.5^{commit}') throw failure;
      throw new Error('unexpected fallback');
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => resolveRelease(''), error => error === failure);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});
