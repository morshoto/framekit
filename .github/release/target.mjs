import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { releaseScope } from './scope.mjs';

const stableTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function selectRelease(releases, requestedTag, resolveTag) {
  if (requestedTag && !stableTag.test(requestedTag)) {
    throw new Error(`Invalid stable release tag: ${requestedTag}`);
  }
  const candidates = releases.flatMap((release) => {
    const tag = release.tag_name || release.name;
    if (release.prerelease || !stableTag.test(tag) || (requestedTag ? tag !== requestedTag : !release.draft)) return [];
    const sha = resolveTag(tag);
    return sha ? [{ id: release.id, tag, sha }] : [];
  });
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    throw new Error(requestedTag
      ? `No release for ${requestedTag} with a tag reachable from main.`
      : 'No eligible pending drafts with a stable tag reachable from main.');
  }
  throw new Error(`Multiple eligible pending drafts: ${candidates.map(({ tag }) => tag).join(', ')}.`);
}

export function listReleases() {
  const json = execFileSync('gh', [
    'api', '--paginate', '--slurp', `repos/${process.env.GITHUB_REPOSITORY}/releases?per_page=100`,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(json).flat();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const resolveTag = (tag) => {
    try {
      const sha = execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      execFileSync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'], { stdio: 'ignore' });
      return sha;
    } catch (error) {
      if (error.status === 1 || error.status === 128) return undefined;
      throw error;
    }
  };
  const { id, tag, sha } = selectRelease(listReleases(), process.env.REQUESTED_TAG, resolveTag);
  const manifest = JSON.parse(execFileSync('git', ['show', sha + ':package.json'], { encoding: 'utf8' }));
  const scope = releaseScope(tag, sha, manifest.version);
  appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope}\nid=${id}\ntag=${tag}\nsha=${sha}\n`);
  const summary = `Release target: ${tag} (${sha})\n\n`;
  console.log(summary);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
