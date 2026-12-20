import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { releaseScope } from './scope.mjs';
import { listReleases } from './target.mjs';

function checkDraft(release, tag, sha, id) {
  if (!Number.isSafeInteger(id) || id <= 0 || release.id !== id || release.name !== tag
      || release.draft !== true || release.prerelease !== false || release.target_commitish !== sha
      || !Array.isArray(release.assets) || release.assets.length !== 0
      || !(release.tag_name === tag || /^untagged-[a-f0-9]{20}$/.test(release.tag_name))) {
    throw new Error('Conflicting release identity, publication state or attachments');
  }
}

export function bindDraft(tag, sha, version, io) {
  releaseScope(tag, sha, version);
  function inspect(expectedId) {
    const matches = io.list().filter((release) => release.name === tag || release.tag_name === tag);
    if (!matches.length && !expectedId) throw new Error('Draft not visible yet', { cause: 'missing' });
    if (matches.length !== 1) throw new Error('Ambiguous release identity');
    const [match] = matches;
    checkDraft(match, tag, sha, expectedId ?? match.id);
    const draft = io.read(match.id);
    checkDraft(draft, tag, sha, match.id);
    if (draft.tag_name !== match.tag_name || io.reachableTag(tag) !== sha) {
      throw new Error('Draft changed or release tag does not resolve to the expected commit on main');
    }
    return draft;
  }

  const before = inspect();
  const body = io.prepare ? io.prepare(before.body) : before.body;
  const patch = {};
  if (before.tag_name !== tag) patch.tag_name = tag;
  if (body !== before.body) patch.body = body;
  if (!Object.keys(patch).length) return before;

  // Formatting may involve network requests. Abort if another writer intervened.
  const current = inspect(before.id);
  if (current.tag_name !== before.tag_name || current.body !== before.body || current.updated_at !== before.updated_at) {
    throw new Error("Release draft changed while preparing notes");
  }
  io.patch(before.id, patch);
  const updated = inspect(before.id);
  if (updated.tag_name !== tag || updated.body !== body) throw new Error('Release tag or prepared notes were not persisted');
  return updated;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, RELEASE_TAG: tag } = process.env;
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const api = (path, ...args) => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/' + path, ...args],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const io = {
    list: listReleases,
    read: (id) => api('releases/' + id),
    reachableTag(name) {
      // The remote tag may have been created after actions/checkout.
      let { object } = api('git/ref/tags/' + name);
      if (object.type === 'tag') ({ object } = api('git/tags/' + object.sha));
      if (object.type !== 'commit' || object.sha !== sha) return undefined;
      const comparison = api('compare/' + sha + '...main?per_page=1');
      return comparison.merge_base_commit.sha === sha ? sha : undefined;
    },
    prepare(body) {
      if (!body?.includes('<!-- Release notes generated')) return body;
      return execFileSync(process.execPath, ['scripts/format-release-notes.mjs'], {
        input: body, encoding: 'utf8', env: { ...process.env, RELEASE_VERSION: tag },
      });
    },
    patch(id, patch) {
      execFileSync('gh', ['api', 'repos/' + repo + '/releases/' + id, '--method', 'PATCH', '--input', '-', '--silent'],
        { input: JSON.stringify(patch) });
    },
  };
  // Retry visibility only before any write. Never replay an uncertain PATCH.
  for (const delay of [0, 2, 5, 10, 20]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay * 1000));
    try {
      const draft = bindDraft(tag, sha, version, io);
      console.log(`Verified draft ${draft.id} for ${tag}`);
      break;
    } catch (error) {
      if (error.cause !== 'missing' || delay === 20) throw error;
    }
  }
}
