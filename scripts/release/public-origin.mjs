import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonRequest } from '../../.github/release/publication.mjs';
import { assertArtifactRelease, releaseScope } from '../../.github/release/scope.mjs';
import { requireOrigin, signer } from './feature-parity.mjs';

const repo = 'morshoto/framekit';
const registry = 'https://registry.npmjs.org';
const run = (cmd, args, options) => execFileSync(cmd, args, {
  stdio: 'pipe', encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024, ...options,
}).trim();
const api = endpoint => JSON.parse(run('gh', ['api', 'repos/' + repo + '/' + endpoint]));
const check = value => { if (!value) throw new Error('Publication proof missing or inconsistent'); };

// This path performs only public reads and disposable, script-free installs.
// The workflow revision authenticates the issuer. The tag pins the checked-out
// candidate, which can differ from the workflow revision on a recovery run.
export async function authenticate(root, { version, commit }) {
  const tag = 'v' + version;
  const scope = releaseScope(tag, commit, version);
  const release = api('releases/tags/' + tag);
  check(release.tag_name === tag && !release.draft && !release.prerelease && release.target_commitish === commit);
  check(api('commits/' + tag).sha === commit);
  if (scope === 'artifact-only') assertArtifactRelease(release, true, tag);
  const name = '@morshoto/framekit';
  const metadata = await jsonRequest(registry + '/@morshoto%2fframekit/' + version);
  check(metadata.name === name && metadata.version === version && metadata.gitHead === commit);
  const url = registry + '/-/npm/v1/attestations/@morshoto%2fframekit@' + version;
  check(metadata.dist.attestations.url === url && metadata.dist.signatures.length > 0);
  const options = { cwd: root, env: { HOME: root, PATH: process.env.PATH } };
  const npm = args => run('npm', [...args, '--registry=' + registry], options);
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-online', name + '@' + version]);
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
  check(lock.packages['node_modules/' + name].integrity === metadata.dist.integrity);
  npm(['audit', 'signatures']);
  const archive = join(root, 'framekit.tgz');
  check(metadata.dist.tarball === registry + '/' + name + '/-/framekit-' + version + '.tgz');
  const response = await fetch(metadata.dist.tarball, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  check(response.ok);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha512').update(bytes).digest();
  check('sha512-' + digest.toString('base64') === metadata.dist.integrity);
  writeFileSync(archive, bytes);
  const proofs = (await jsonRequest(url)).attestations.filter(a => a.predicateType === 'https://slsa.dev/provenance/v1');
  check(proofs.length === 1);
  const bundle = join(root, 'npm.bundle.json');
  writeFileSync(bundle, JSON.stringify(proofs[0].bundle));
  const verified = JSON.parse(run('gh', ['attestation', 'verify', archive, '--repo', repo, '--bundle', bundle,
    '--cert-identity', signer, '--digest-alg', 'sha512', '--format', 'json']));
  check(verified.length === 1);
  const result = verified[0].verificationResult;
  const invocation = result.statement.predicate.runDetails.metadata.invocationId;
  const match = /^https:\/\/github\.com\/morshoto\/framekit\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(invocation);
  check(match);
  const workflow = api('actions/runs/' + match[1] + '/attempts/' + match[2]);
  check(workflow.path === '.github/workflows/release.yml' && workflow.event === 'workflow_dispatch'
    && workflow.head_branch === 'main' && workflow.conclusion === 'success');
  requireOrigin(result, version, digest.toString('hex'), workflow.head_sha);
  return archive;
}
