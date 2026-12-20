import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const attempts = 17;
export const delay = 60_000;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const fail = code => { throw new Error('NPM_' + code); };

export async function jsonRequest(url, token, request = fetch) {
  try {
    const response = await request(url, {
      headers: { 'cache-control': 'no-cache', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    if (response.status === 404 && token) return { status: 'absent' };
    if (!response.ok) fail('REGISTRY');
    return await response.json();
  } catch { fail('REGISTRY'); }
}

function inspect(expected, packument) {
  const latest = packument?.['dist-tags']?.latest;
  const versions = packument?.versions;
  if (packument?.name !== expected.name || typeof latest !== 'string' || !stable.test(latest)
      || versions?.[latest]?.version !== latest || versions[latest].name !== expected.name) fail('REGISTRY');
  if (!Object.hasOwn(versions, expected.version)) {
    const current = latest.split('.').map(BigInt);
    const diff = expected.version.split('.').map((x, i) => BigInt(x) - current[i]).find(x => x !== 0n);
    if (!diff) fail('REGISTRY');
    const tag = diff > 0n ? 'latest' : 'recovery-' + expected.version;
    if (tag !== 'latest' && Object.hasOwn(packument['dist-tags'], tag)) fail('CONFLICT');
    return tag;
  }
  const found = versions[expected.version];
  if (!found || found.name !== expected.name || found.version !== expected.version || found.gitHead !== expected.gitHead) fail('IDENTITY');
  if (found.dist?.integrity !== expected.integrity) fail('INTEGRITY');
  if (found.dist?.attestations?.provenance?.predicateType !== 'https://slsa.dev/provenance/v1') fail('PROVENANCE');
  return '';
}

// Empty tag means verification only. Never retry a write reserved by an earlier run,
// even after a timeout or a visibility miss on a subsequent dispatch.
export async function decide(expected, io, authorized, allowAbsence = true) {
  if (!authorized) fail('AUTHORIZATION');
  for (let i = 0; i < 2; i++) {
    const tag = inspect(expected, await io.registry());
    const lifecycle = await io.lifecycle();
    if (['validating', 'pending'].includes(lifecycle)) fail('PENDING');
    if (!['absent', 'published', 'unconfigured'].includes(lifecycle)) fail('LIFECYCLE');
    if (!tag) {
      if (lifecycle === 'absent') fail('PENDING');
      return '';
    }
    if (!allowAbsence) fail('AUTHORIZATION');
    if (await io.reserved()) fail('PENDING');
    if (lifecycle === 'published') fail('PENDING');
    if (i === 0) await io.sleep(5_000);
    else {
      await io.reserve();
      return tag;
    }
  }
}

export async function verify(expected, io) {
  for (let i = 1; i <= attempts; i++) {
    io.progress?.(i);
    const lifecycle = await io.lifecycle();
    if (!['unconfigured', 'published', 'validating', 'pending', 'absent'].includes(lifecycle)) fail('LIFECYCLE');
    if (['published', 'unconfigured'].includes(lifecycle) && !inspect(expected, await io.registry())) {
      try { await io.audit(); } catch { fail('PROVENANCE'); }
      return;
    }
    if (i < attempts) await io.sleep(delay);
  }
  fail('PENDING');
}

function audit(expected) {
  const cwd = mkdtempSync(join(tmpdir(), 'framekit-signatures-'));
  const { NPM_LIFECYCLE_TOKEN, GH_TOKEN, ACTIONS_ID_TOKEN_REQUEST_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL, ...env } = process.env;
  const options = { cwd, env, stdio: 'pipe', timeout: 120_000 };
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, dependencies: { [expected.name]: expected.version } }));
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-online'], options);
    const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'));
    if (lock.packages['node_modules/' + expected.name]?.integrity !== expected.integrity) fail('INTEGRITY');
    execFileSync('npm', ['audit', 'signatures'], options);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

function operations(expected, report) {
  const { GITHUB_REPOSITORY: repo, NPM_LIFECYCLE_TOKEN: token } = process.env;
  const context = 'framekit/npm/v' + expected.version;
  const gh = (...args) => JSON.parse(execFileSync('gh', ['api', ...args], {
    encoding: 'utf8', stdio: 'pipe', timeout: 30_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: process.env.GH_TOKEN },
  }));
  const encoded = '@' + encodeURIComponent(expected.name.slice(1));
  const registry = 'https://registry.npmjs.org/';
  return {
    sleep, progress: n => { report.attempts = n; },
    registry: () => jsonRequest(registry + encoded),
    lifecycle: async () => token ? (await jsonRequest(registry + '-/package/' + encoded + '/version/' + expected.version + '/status', token))?.status : 'unconfigured',
    reserved() {
      const pages = gh('--paginate', '--slurp', 'repos/' + repo + '/commits/' + expected.gitHead + '/statuses?per_page=100');
      if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) fail('JOURNAL');
      return pages.flat().some(entry => entry.context === context);
    },
    reserve() {
      const status = gh('--method', 'POST', 'repos/' + repo + '/statuses/' + expected.gitHead,
        '-f', 'context=' + context, '-f', 'state=success', '-f', 'description=Reserved one npm write. Publication requires separate registry verification.');
      if (!Number.isSafeInteger(status.id) || status.context !== context || !this.reserved()) fail('JOURNAL');
    },
    audit: () => audit(expected),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, archive] = process.argv.slice(2);
  const report = { attempts: 0 };
  try {
    const { RELEASE_TAG: tag, RELEASE_SHA: gitHead } = process.env;
    const version = tag.slice(1);
    const name = '@morshoto/framekit';
    const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { stdio: 'pipe', env: { PATH: process.env.PATH } }));
    if (!stable.test(version) || manifest.name !== name || manifest.version !== version || manifest.gitHead !== gitHead) fail('IDENTITY');
    const expected = { name, version, gitHead, integrity: 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64') };
    const io = operations(expected, report);
    if (mode === 'plan') {
      report.dist_tag = await decide(expected, io, process.env.CONFIRM_PUBLISH === 'true', process.env.ALLOW_ABSENCE === 'true');
      report.npm = report.dist_tag ? 'ABSENT' : 'PUBLISHED';
    } else if (mode === 'verify') {
      await verify(expected, io);
      Object.assign(report, { npm: 'PUBLISHED', integrity: 'VERIFIED', provenance: 'VERIFIED' });
    } else fail('MODE');
  } catch (error) {
    const code = /^NPM_[A-Z_]+$/.test(error.message) ? error.message : 'NPM_UNAVAILABLE';
    report.failure_code = code;
    report.npm = code === 'NPM_PENDING' ? 'PENDING' : 'BLOCKED';
    if (code === 'NPM_INTEGRITY') report.integrity = 'CONFLICT';
    if (code === 'NPM_PROVENANCE') report.provenance = 'MISSING';
    console.error(code);
    process.exitCode = 1;
  } finally {
    for (const [key, value] of Object.entries(report)) appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
  }
}
