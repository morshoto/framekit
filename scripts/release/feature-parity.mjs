import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const sha = /^[a-f0-9]{40}$/;
const fields = {
  version: /^\d+\.\d+\.\d+$/, commit: sha, tree: sha,
  sha256: /^[a-f0-9]{64}$/, platform: /^(darwin|linux|win32)-(arm64|x64)$/,
};
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);

export function observedIdentity(record) {
  return Object.fromEntries(Object.entries(fields).map(([key, pattern]) =>
    [key, valid(pattern, record?.[key]) ? record[key] : 'missing or invalid']));
}

// Only the authenticated download may use a separate diagnostic pin.
// assessParity always receives the original reviewed candidate manifest.
export function publicSmokeTarget(expected) {
  if (!Object.hasOwn(expected, 'publishedSha256')) return expected;
  if (!valid(fields.sha256, expected.publishedSha256)) throw new Error('Invalid published digest');
  return { ...expected, sha256: expected.publishedSha256 };
}

export const semanticPaths = {
  providerBased: ['analysis', 'visualReview', 'planning', 'indexed'],
  agentBased: ['discovery', 'uncertainty', 'pixels', 'timing', 'observation', 'missing', 'preview', 'wrongSource', 'stale'],
  noVision: ['discovery', 'uncertainty', 'privateImages', 'unknown'],
};

export function pathVerified(name, path, record) {
  return path?.provider === (name === 'providerBased' ? 'configured' : 'unconfigured')
    && path.sharing === (name === 'agentBased' ? 'agent' : 'local-review')
    && Object.keys(fields).every(key => valid(fields[key], path[key]) && path[key] === record[key])
    && path.runtime?.commit === record.commit && path.runtime.version === record.version
    && valid(fields.sha256, path.installed) && path.installed === record.installed
    && ['isolated', 'registered', ...semanticPaths[name]].every(key => path.checks?.[key] === true);
}

// Inputs are trusted evaluator records. Never echo arbitrary strings from artifacts.
export function assessParity({ expected, observed, qa, published }) {
  const differences = [];
  function compare(field, wanted, actual) {
    if (wanted !== actual) differences.push({ field, expected: wanted, observed: actual });
  }
  const records = { candidate: observed, qa };
  if (published !== undefined) records.published = published;
  for (const [label, record] of Object.entries(records)) {
    const identity = observedIdentity(record);
    for (const [field, pattern] of Object.entries(fields)) {
      compare(label + '.' + field, valid(pattern, expected?.[field]) ? expected[field] : 'invalid expectation',
        identity[field]);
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
    for (const name of Object.keys(semanticPaths)) {
      compare(label + '.' + name, true, record?.paths?.[name]?.status === 'PASS'
        && pathVerified(name, record.paths[name], record));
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
    const parent = merge + '^1';
    if (git('merge-base', parent, head) !== base) return false;
    const landed = git('rev-parse', merge + '^{tree}');
    if (landed === git('rev-parse', parent + '^{tree}')) return false;
    // An intervening edit can change blob IDs and diff context. Reconstruct
    // the entire clean merge without touching the checkout or index.
    return git('merge-tree', '--write-tree', parent, head) === landed;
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
