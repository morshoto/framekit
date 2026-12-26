import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { syncRegistry } from './mcp-sync.mjs';
import { validateRecoveryInputs } from './recovery-inputs.mjs';
import { resolveRelease } from './target.mjs';

export async function recover(env, io) {
  const { RELEASE_TAG: tag, EXPECTED_SHA: sha, MODE: mode } = env;
  if (env.GITHUB_REPOSITORY !== 'morshoto/framekit' || !sha ||
      !['release', 'registry-dry-run', 'registry-only'].includes(mode)) throw Error('INVALID_TARGET');
  validateRecoveryInputs({ release_tag: tag, expected_sha: sha, confirm_publish: env.CONFIRM_PUBLISH }, env.GITHUB_REF);
  const approved = env.APPROVED_TARGET === tag + '@' + sha;
  if (mode === 'registry-only' && !approved) throw Error('APPROVAL_REQUIRED');
  const target = io.resolve(tag, sha);
  if (target.sha !== sha || target.tag !== tag || target.release.draft !== false) throw Error('INVALID_TARGET');
  return syncRegistry(target, approved && mode !== 'registry-dry-run', io);
}

async function read(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (response.status === 404) return null;
  if (!response.ok) throw Error('LOOKUP_FAILED');
  return response.json();
}

function publish(record) {
  const cwd = mkdtempSync(join(tmpdir(), 'mcp-publish-'));
  const run = (command, ...args) => execFileSync(command, args, {
    cwd, stdio: 'ignore', timeout: 30000, env: { ...process.env, HOME: cwd, GH_TOKEN: '' },
  });
  try {
    writeFileSync(join(cwd, 'server.json'), JSON.stringify(record));
    run('curl', '--fail', '--silent', '--location', '--proto', '=https', '-o', 'publisher.tgz',
      'https://github.com/modelcontextprotocol/registry/releases/download/v1.8.1/mcp-publisher_linux_amd64.tar.gz');
    writeFileSync(join(cwd, 'checksum'), 'a06c9096dcb9727c13555b6be26c7effa707b01f06a4c561ba7a3635443cf2cc  publisher.tgz\n');
    run('sha256sum', '--check', 'checksum');
    run('tar', '-xzf', 'publisher.tgz', 'mcp-publisher');
    run('./mcp-publisher', 'login', 'github-oidc');
    run('./mcp-publisher', 'publish');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const advice = {
  INVALID_TARGET: 'Check main, public release tag and exact SHA.',
  APPROVAL_REQUIRED: 'Obtain separate maintainer approval for this tag and SHA.',
  NPM_TIMEOUT: 'Wait for npm visibility and retry registry-dry-run.',
  NPM_CONFLICT: 'Inspect npm ownership, provenance, binary, license, dependencies and gitHead.',
  LISTING_CONFLICT: 'Inspect the existing identity and invocation before retrying.',
  READBACK_TIMEOUT: 'Check OIDC, publisher checksum and pending public readback before registry-only recovery.',
  LOOKUP_FAILED: 'Check public registry availability and retry registry-dry-run.',
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let message;
  try {
    const outcome = await recover(process.env, {
      resolve: resolveRelease, sleep, publish,
      manifest: sha => JSON.parse(execFileSync('git', ['show', sha + ':package.json'], { encoding: 'utf8' })),
      npm: () => read('https://registry.npmjs.org/@morshoto%2fframekit'),
      lookup: (name, version) => read('https://registry.modelcontextprotocol.io/v0.1/servers/' +
        encodeURIComponent(name) + '/versions/' + version),
    });
    message = process.env.RELEASE_TAG + ' @ ' + process.env.EXPECTED_SHA + ' — ' + outcome;
    if (outcome === 'would-publish') message += '. No write. Use approved registry-only recovery.';
  } catch (error) {
    const code = Object.hasOwn(advice, error.message) ? error.message : 'INVALID_TARGET';
    message = code + ' — ' + advice[code];
    process.exitCode = 1;
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## MCP Registry\n\n' + message + '\n\nThis job does not change npm or Git tags.\n');
  console.log(message);
}
