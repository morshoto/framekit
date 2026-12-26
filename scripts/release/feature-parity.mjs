import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const sha = /^[a-f0-9]{40}$/;
const fields = {
  version: /^\d+\.\d+\.\d+$/, commit: sha, tree: sha,
  sha256: /^[a-f0-9]{64}$/, platform: /^(darwin|linux|win32)-(arm64|x64)$/,
};
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);

// Inputs are trusted evaluator records. Never echo arbitrary strings from artifacts.
export function assessParity({ expected, observed, qa, published }) {
  const differences = [];
  function compare(field, wanted, actual) {
    if (wanted !== actual) differences.push({ field, expected: wanted, observed: actual });
  }
  const records = { candidate: observed, qa };
  if (published !== undefined) records.published = published;
  for (const [label, record] of Object.entries(records)) {
    for (const [field, pattern] of Object.entries(fields)) {
      compare(label + '.' + field, valid(pattern, expected?.[field]) ? expected[field] : 'invalid expectation',
        valid(pattern, record?.[field]) ? record[field] : 'missing or invalid');
    }
  }
  compare('qa.issue', 1290, qa?.issue === 1290 ? 1290 : 'missing or invalid');
  for (const field of ['unaided', 'delivery', 'noVision']) {
    compare('qa.' + field, 'PASS', qa?.[field] === 'PASS' ? 'PASS' : 'not qualified');
  }
  const modules = expected?.modules;
  const changes = expected?.changes;
  compare('manifest.modules', true, Array.isArray(modules) && modules.length > 0);
  compare('manifest.changes', true, Array.isArray(changes) && changes.length > 0);
  for (const label of Object.keys(records).filter(key => key !== 'qa')) {
    const record = records[label];
    for (const field of ['isolated', 'registered', 'analysis', 'visualReview', 'planning']) {
      compare(label + '.' + field, true, record?.smoke?.[field] === true);
    }
    if (Array.isArray(modules)) modules.forEach((path, i) => {
      compare(label + '.modules[' + i + ']', true,
        valid(/^(?:apps|adapters|packages)\/(?:[\w-]+\/)*[\w-]+\.(?:m?js|py)$/, path)
        && Array.isArray(record?.files) && record.files.includes(path));
    });
    if (Array.isArray(changes)) changes.forEach((change, i) => {
      compare(label + '.changes[' + i + ']', true, valid(sha, change?.head) && record?.included?.[i] === true);
    });
  }
  if (published !== undefined) compare('published.authenticated', true, published?.authenticated === true);
  return { status: differences.length ? 'BLOCKED' : 'PASS', differences };
}

// Compare the complete PR diff with the landed first-parent delta. A matching
// title, PR number or unreachable squash commit is insufficient.
export function included(cwd, release, { head, base, merge }) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  const ancestor = (a, b) => {
    try { git('merge-base', '--is-ancestor', a, b); return true; } catch { return false; }
  };
  if (![head, release].every(value => valid(sha, value))) return false;
  if (ancestor(head, release)) return true;
  if (![base, merge].every(value => valid(sha, value)) || !ancestor(merge, release) || !ancestor(base, head)) return false;
  try {
    const diff = (from, to) => git('diff', '--binary', '--no-ext-diff', '--no-textconv', from, to);
    const patch = diff(base, head);
    return Boolean(patch) && patch === diff(merge + '^1', merge);
  } catch { return false; }
}

export const repository = 'https://github.com/morshoto/framekit';
const workflow = { repository, path: '.github/workflows/release.yml', ref: 'refs/heads/main' };
export const signer = repository + '/' + workflow.path + '@' + workflow.ref;

// Only consume the verificationResult returned by successful gh attestation verify.
export function requireOrigin(result, version, sha512, workflowCommit) {
  const cert = result?.signature?.certificate;
  const statement = result?.statement;
  const build = statement?.predicate?.buildDefinition;
  if (!valid(sha, workflowCommit) || !valid(/^[a-f0-9]{128}$/, sha512) || !valid(fields.version, version)
      || cert?.subjectAlternativeName !== signer || cert.issuer !== 'https://token.actions.githubusercontent.com'
      || cert.sourceRepositoryDigest !== workflowCommit || cert.runnerEnvironment !== 'github-hosted'
      || statement?.predicateType !== 'https://slsa.dev/provenance/v1'
      || !isDeepStrictEqual(statement.subject, [{ name: 'pkg:npm/%40morshoto/framekit@' + version, digest: { sha512 } }])
      || !isDeepStrictEqual(build?.externalParameters?.workflow, workflow)
      || !isDeepStrictEqual(build.resolvedDependencies, [{ uri: 'git+' + repository + '@refs/heads/main', digest: { gitCommit: workflowCommit } }])) {
    throw new Error('Unverified npm origin');
  }
}
