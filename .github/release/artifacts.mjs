import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseScope } from './scope.mjs';

export function verifyRegistryIntegrity(published, checked, artifact) {
  if (published === undefined) return false;
  if (published !== checked) throw new Error(`${artifact}: npm integrity mismatch.`);
  return true;
}

export function missingNativeAssets(checked, attached) {
  return Object.keys(checked).filter((name) => {
    if (!Object.hasOwn(attached, name)) return true;
    if (attached[name] !== checked[name]) throw new Error(`${name}: native asset checksum mismatch.`);
    return false;
  });
}

function digest(file, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(readFileSync(file)).digest(encoding);
}

function verifyRemoteTag(tag, sha) {
  const ref = `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const remote = execFileSync('git', ['ls-remote', '--exit-code', 'origin', ref, peeled], { encoding: 'utf8' });
  const refs = new Map(remote.trim().split('\n').map((line) => {
    const [commit, name] = line.split('\t');
    return [name, commit];
  }));
  const actual = refs.get(peeled) ?? refs.get(ref);
  if (actual !== sha) throw new Error(`Release tag ${tag} moved from ${sha} to ${actual}.`);
}

function releaseAssets(mode, directory, existingDirectory, mcpb = false) {
  const { GITHUB_REPOSITORY: repository, RELEASE_ID: id, RELEASE_TAG: tag } = process.env;
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  releaseScope(tag, process.env.RELEASE_SHA, manifest.version, 'full');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== process.env.RELEASE_SHA || manifest.name !== '@morshoto/framekit') throw new Error('Unexpected release checkout');
  const endpoint = `repos/${repository}/releases/${id}`;
  const release = JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8' }));
  const archive = mcpb ? `framekit-${manifest.version}.mcpb` : `FramekitFinalCutWorkflow-${tag.slice(1)}.zip`;
  const checksum = `${archive}.sha256`;
  if (mcpb && readFileSync(join(directory, checksum), 'utf8') !== digest(join(directory, archive)) + '  ' + archive + '\n') {
    throw new Error('Claude bundle checksum mismatch');
  }
  if (release.tag_name !== tag || String(release.id) !== id || release.target_commitish !== head) throw new Error(`Release ${id} no longer identifies ${tag}.`);

  mkdirSync(existingDirectory, { recursive: true });
  const attached = {};
  for (const name of [archive, checksum]) {
    const asset = release.assets.find((entry) => entry.name === name);
    if (!asset) continue;
    if (asset.state !== 'uploaded') throw new Error(`${name}: incomplete asset upload.`);
    const path = join(existingDirectory, name);
    const fd = openSync(path, 'wx');
    try {
      const command = mode === 'public'
        ? ['curl', ['--fail', '--silent', '--show-error', '--location', asset.browser_download_url]]
        : ['gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${asset.id}`]];
      execFileSync(command[0], command[1], { stdio: ['ignore', fd, 'inherit'] });
    } finally {
      closeSync(fd);
    }
    attached[name] = digest(path);
  }

  if (mode === 'prepare') {
    if (!Object.hasOwn(attached, archive) && Object.hasOwn(attached, checksum)) {
      throw new Error(`${checksum}: attached checksum has no matching archive.`);
    }
    return;
  }

  const checked = Object.fromEntries([archive, checksum].map((name) => [name, digest(join(directory, name))]));
  const missing = missingNativeAssets(checked, attached);
  if (mode === 'public') {
    if (release.draft || missing.length) throw new Error(`Public release assets unavailable for ${tag}: ${missing.join(', ')}`);
    return;
  }

  if (!release.draft && missing.length) throw new Error(`Published release ${tag} is missing: ${missing.join(', ')}`);
  for (const name of missing) {
    const uploadUrl = new URL(release.upload_url.split('{')[0]);
    if (uploadUrl.origin !== 'https://uploads.github.com') throw new Error('Unexpected release asset upload host.');
    uploadUrl.searchParams.set('name', name);
    execFileSync('gh', [
      'api', '--method', 'POST', uploadUrl.href, '-H', 'Content-Type: application/octet-stream',
      '--input', join(directory, name), '--silent',
    ], { stdio: 'inherit' });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, value, label] = process.argv.slice(2);
  switch (mode) {
    case 'verify-tag':
      verifyRemoteTag(file, value);
      break;
    case 'npm-integrity':
      console.log(verifyRegistryIntegrity(value, `sha512-${digest(file, 'sha512', 'base64')}`, label));
      break;
    case 'ensure-checksum': {
      const checksum = file + '.sha256';
      const expected = `${digest(file)}  ${file.split('/').at(-1)}\n`;
      if (!existsSync(checksum)) writeFileSync(checksum, expected, { flag: 'wx' });
      if (readFileSync(checksum, 'utf8') !== expected) throw new Error(`${checksum}: archive checksum mismatch.`);
      break;
    }
    case 'prepare':
    case 'attach':
    case 'public':
      releaseAssets(mode, file, value);
      break;
    case 'mcpb-attach':
    case 'mcpb-public':
      releaseAssets(mode.slice(5), file, value, true);
      break;
    default:
      throw new Error(`Unknown release artifact operation: ${mode}`);
  }
}
