import { execFileSync } from 'node:child_process';

export const isolatedTag = 'v0.3.5';
const cutoff = '8704300c3fb4ce4158d77b2fa1fc8f9d9fb9db6d';
const safety = 'ed8d20d8c44f72dd5400c7a5223fa459771266c3';
const metadata = '28c983ed3f79da2112b9eb72eef945d7aaffb8f4';
// A separate reviewed main PR must pin the final protected squash after QA.
const approved = { sha: '9cda3b30a1e3601a74db21a473d9d931dc264055', tree: 'ec0affe42c76002cc641ca6708a4824a719ccce4' };
const mainRuleset = 20905528;

function protectedBranch(rules) {
  const find = type => rules.find(rule => rule.type === type && rule.ruleset_id === mainRuleset);
  const checks = find('required_status_checks')?.parameters;
  const methods = find('pull_request')?.parameters?.allowed_merge_methods;
  const contexts = ['Lint / static checks', 'Unit / integration tests', 'Swift type-check', 'CodeQL PR policy', 'CI passed'];
  return methods?.length === 1 && methods[0] === 'squash'
    && checks?.strict_required_status_checks_policy === true
    && contexts.every(context => checks.required_status_checks.some(check =>
      check.context === context && check.integration_id === 15368))
    && ['deletion', 'non_fast_forward', 'required_linear_history'].every(find);
}

export function assertIsolated(pin, { sha, tree, base, branch, rules, main, history }) {
  const expected = [sha + ' ' + metadata, metadata + ' ' + safety, safety + ' ' + cutoff];
  if (!pin || !/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(tree)
      || sha !== pin.sha || tree !== pin.tree || branch !== sha || base !== cutoff
      || [metadata, safety, cutoff].includes(sha)
      || history !== expected.join('\n') || !protectedBranch(main) || !protectedBranch(rules)) {
    throw new Error('Unverified isolated release');
  }
}

export function verifyAncestry(tag, sha) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
  if (tag !== isolatedTag) {
    git('merge-base', '--is-ancestor', sha, 'origin/main');
    return;
  }
  if (!approved || sha === metadata || approved.sha !== sha) throw new Error('Isolated release not authorized');
  const api = path => JSON.parse(execFileSync('gh', [
    'api', 'repos/' + process.env.GITHUB_REPOSITORY + '/' + path,
  ], { encoding: 'utf8', stdio: 'pipe' }));
  assertIsolated(approved, {
    sha,
    // Read one extra row to reject overflow as well as extra parents.
    history: git('rev-list', '--parents', '--max-count=4', cutoff + '..' + sha),
    main: api('rules/branches/main'),
    tree: git('rev-parse', '--verify', sha + '^{tree}'),
    base: git('merge-base', '--all', sha, 'origin/main'),
    branch: api('git/ref/heads/release/' + isolatedTag).object.sha,
    rules: api('rules/branches/release%2F' + isolatedTag),
  });
}
