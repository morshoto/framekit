import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactNotesFor } from '../../../.github/release/scope.mjs';
import { validateRecoveryInputs } from '../../../.github/release/recovery-inputs.mjs';
import test from 'node:test';
import { assertIsolated, verifyAncestry } from '../../../.github/release/ancestry.mjs';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const cutoff = '8704300c3fb4ce4158d77b2fa1fc8f9d9fb9db6d';
const safety = 'ed8d20d8c44f72dd5400c7a5223fa459771266c3';
const previous = '28c983ed3f79da2112b9eb72eef945d7aaffb8f4';
const pin = { sha, tree };
const rules = ['deletion', 'non_fast_forward', 'required_linear_history', 'pull_request', 'required_status_checks'].map(type => ({ type, ruleset_id: 20905528 }));
rules[3].parameters = { allowed_merge_methods: ['squash'] };
rules[4].parameters = {
  strict_required_status_checks_policy: true,
  required_status_checks: ['Lint / static checks', 'Unit / integration tests', 'Swift type-check', 'CodeQL PR policy', 'CI passed']
    .map(context => ({ context, integration_id: 15368 })),
};
const evidence = { sha, tree, base: cutoff, branch: sha, rules, main: rules, history: [sha + ' ' + previous, previous + ' ' + safety, safety + ' ' + cutoff].join('\n') };

test('isolation requires an immutable pin, protected tip and exact divergence point', () => {
  assert.doesNotThrow(() => assertIsolated(pin, evidence));
  for (const key of ['sha', 'tree', 'base', 'branch']) {
    assert.throws(() => assertIsolated(pin, { ...evidence, [key]: 'c'.repeat(40) }));
  }
  for (const rule of rules) {
    assert.throws(() => assertIsolated(pin, { ...evidence, rules: rules.filter(r => r !== rule) }));
  }
  for (const history of [
    sha + ' ' + cutoff, sha + ' ' + safety + '\n' + safety + ' ' + cutoff,
    evidence.history.replace(safety, sha), evidence.history.replace(previous, previous + ' ' + safety),
    evidence.history + '\n' + cutoff + ' ' + sha,
  ]) assert.throws(() => assertIsolated(pin, { ...evidence, history }));
  assert.throws(() => assertIsolated(null, evidence));
  assert.throws(() => verifyAncestry('v0.3.5', previous), /not authorized/);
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

test('isolation keeps the publishing workflow off push events', () => {
  const workflow = readFileSync('.github/workflows/release-check.yml', 'utf8');
  assert.doesNotMatch(workflow, /^ +push:/m);
  assert.match(workflow, /^ +pull_request:/m);
});

test('v0.3.6 preparation can only plan during the synced version window', () => {
  const workflow = readFileSync('.github/workflows/prepare-v036.yml', 'utf8');
  assert.match(workflow, /push:\n    branches: \[main\]/);
  assert.match(workflow, /if: steps\.window\.outputs\.ready == 'true'/);
  assert.match(workflow, /mode: plan/);
  assert.doesNotMatch(workflow, /mode: apply|workflow_dispatch|release\.yml|git push/);
  assert.equal(workflow.match(/Songmu\/tagpr@/g)?.length, 1);
  assert.match(workflow, /plugins\/framekit\/\.codex-plugin\/plugin\.json/);
  assert.match(workflow, /0\.3\.5 \|\| exit 0/);
  assert.match(workflow, /9cda3b30a1e3601a74db21a473d9d931dc264055/);
});

test('even a stale push cannot apply the isolated tag through plan validation', async () => {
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

test('all isolated recovery modes require an explicit commit', () => {
  for (const mode of ['preflight', 'verify-only', 'repair-draft', 'publish-npm', 'resume-release']) {
    const request = { mode, release_tag: 'v0.3.5', reason: 'test', confirm_publish: ['publish-npm', 'resume-release'].includes(mode) };
    assert.throws(() => validateRecoveryInputs(request, 'refs/heads/main'), /INVALID_SHA/);
    assert.equal(validateRecoveryInputs({ ...request, expected_sha: sha }, 'refs/heads/main').expected_sha, sha);
  }
});

test('trusted release, repair and draft readback verify a single correction squash in Git', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'framekit-isolated-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(cwd, 'plugins/framekit/.codex-plugin'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@morshoto/framekit', version: '0.3.5' }));
  writeFileSync(join(cwd, 'plugins/framekit/.codex-plugin/plugin.json'), JSON.stringify({ name: 'framekit', version: '0.3.5' }));
  git('add', '.');
  const snapshot = git('write-tree');
  const commit = (label, ...parents) => git('commit-tree', snapshot, '-m', label, ...parents.flatMap(p => ['-p', p]));
  const base = commit('cutoff');
  const fix = commit('safety', base);
  const failed = commit('metadata', fix);
  const candidate = commit('P0', failed);
  const main = commit('development', base);
  git('update-ref', 'refs/remotes/origin/main', main);

  // Substitute only the immutable IDs in disposable policy copies. No tags
  // are created. Both remote refs and the local peeled tag are read fixtures.
  const directory = join(cwd, '.github/release');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(cwd, 'scripts/build'), { recursive: true });
  for (const file of ['target', 'scope', 'recovery-inputs', 'manual-deploy', 'bind-draft']) {
    copyFileSync('.github/release/' + file + '.mjs', join(directory, file + '.mjs'));
  }
  copyFileSync('scripts/build/source-instructions.mjs', join(cwd, 'scripts/build/source-instructions.mjs'));
  const policy = readFileSync('.github/release/ancestry.mjs', 'utf8')
    .replace(cutoff, base).replace(safety, fix).replace(previous, failed);
  const approve = value => writeFileSync(join(directory, 'ancestry.mjs'),
    policy.replace(/^const approved = .*;$/m, 'const approved = ' + JSON.stringify(value) + ';'));
  writeFileSync(join(cwd, 'git'), `#!/bin/sh
if [ "$1 $2 $3" = "rev-parse --verify refs/tags/v0.3.5^{commit}" ]; then echo "$TAG_SHA"; exit; fi
PATH="$REAL_PATH" exec git "$@"
`, { mode: 0o755 });
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
case "$*" in
  "api repos/mock/test/rules/branches/"*) echo "$RULES" ;;
  "api repos/mock/test/git/ref/heads/release/v0.3.5") echo "$BRANCH" ;;
  "api repos/mock/test/git/ref/tags/v0.3.5") echo "$REMOTE_TAG" ;;
  "api --paginate --slurp repos/mock/test/releases?per_page=100") printf '[[%s]]' "$DRAFT" ;;
  "api repos/mock/test/releases/7") printf '%s' "$DRAFT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  const request = { release_tag: 'v0.3.5', expected_sha: candidate, reason: 'fixture' };
  const reference = id => JSON.stringify({ object: { type: 'commit', sha: id } });
  const draft = { id: 7, name: request.release_tag, tag_name: request.release_tag, draft: true, prerelease: false,
    target_commitish: candidate, assets: [],
    body: '<!-- Framekit formatted release notes -->\n\n## Summary\n\n' + artifactNotesFor(request.release_tag) + '\n\n## Changelog\n' };
  const run = (args, changes = {}) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: {
    ...env, REAL_PATH: env.PATH, PATH: cwd + ':' + env.PATH, GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'mock/test',
    GITHUB_OUTPUT: join(cwd, 'output'), GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
    TAG_SHA: candidate, BRANCH: reference(candidate), REMOTE_TAG: reference(candidate), RULES: JSON.stringify(rules),
    DRAFT: JSON.stringify(draft), EXPECTED_SHA: candidate, RELEASE_TAG: request.release_tag,
    REQUEST: JSON.stringify({ ...request, mode: 'repair-draft' }), ...changes,
  } });
  const repair = ['.github/release/manual-deploy.mjs', 'inspect'];
  const bind = ['.github/release/bind-draft.mjs', '--repair-draft'];
  const valid = { sha: candidate, tree: snapshot };
  approve(null);
  assert.notEqual(run(repair).status, 0);
  approve(valid);
  for (const args of [repair, bind]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(run(args, { BRANCH: reference(main) }).status, 0);
    assert.notEqual(run(args, { RULES: '[]' }).status, 0);
  }
  const resolve = input => run(['.github/release/target.mjs'], {
    DISPATCH_INPUTS: JSON.stringify({ ...request, confirm_publish: true, ...input }),
  });
  const resolved = resolve({});
  assert.equal(resolved.status, 0, resolved.stderr);
  for (const change of [{ expected_sha: '' }, { expected_sha: failed }, { release_tag: '' }, { release_tag: 'v0.3.6' }]) {
    assert.notEqual(resolve(change).status, 0);
  }
  assert.notEqual(run(bind, { REMOTE_TAG: reference(failed) }).status, 0);
  assert.notEqual(run(bind, { DRAFT: JSON.stringify({ ...draft, target_commitish: main }) }).status, 0);
  assert.notEqual(run(repair, { TAG_SHA: failed }).status, 0);
  const ordinary = id => run(['--input-type=module', '-e',
    "import {verifyAncestry} from './.github/release/ancestry.mjs'; verifyAncestry('v0.3.6', '" + id + "')"]);
  assert.equal(ordinary(main).status, 0);
  assert.notEqual(ordinary(candidate).status, 0);
  for (const id of [failed, commit('extra', candidate), commit('merge', failed, main), commit('skipped safety', base)]) {
    approve({ sha: id, tree: snapshot });
    assert.notEqual(run(repair, { TAG_SHA: id, BRANCH: reference(id),
      REQUEST: JSON.stringify({ ...request, mode: 'repair-draft', expected_sha: id }) }).status, 0);
  }
});
