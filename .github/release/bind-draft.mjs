import { isolatedTag, verifyAncestry } from './ancestry.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertArtifactRelease, inspectCandidate, releaseScope } from './scope.mjs';
import { listReleases } from './target.mjs';

const generated = /^<!-- Release notes generated(?: using configuration in \.github\/release\.yml at (?:[a-f0-9]{40}|main))? -->\r?\n/;
const formatted = '<!-- Framekit formatted release notes -->';

function failure(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function permission(error) {
  return [401, 403].includes(error?.status) || /HTTP (401|403)\b/.test(String(error?.stderr));
}

function checkDraft(release, tag, sha, id) {
  if (release?.target_commitish !== sha) throw failure('DRAFT_TARGET');
  if (!Number.isSafeInteger(id) || id <= 0 || release.id !== id || release.name !== tag
      || release.draft !== true || release.prerelease !== false || release.assets?.length !== 0
      || !Array.isArray(release.assets) || (release.body != null && typeof release.body !== 'string')
      || !(release.tag_name === tag || /^untagged-[a-f0-9]{20}$/.test(release.tag_name))) {
    throw failure('DRAFT_CONFLICT');
  }
}

function equalNotes(actual, expected) {
  if (actual === expected) return true;
  if (!generated.test(expected) || typeof actual !== 'string') return false;
  const canonical = (text) => text.replaceAll('\r\n', '\n').replace(/\n+$/, '');
  return canonical(actual) === canonical(expected);
}

export function bindDraft(tag, sha, version, io) {
  try { releaseScope(tag, sha, version); } catch { throw failure('DRAFT_TARGET'); }
  const state = io.state ?? {};
  function inspect(expectedId, afterWrite = false) {
    const matches = io.list().filter((release) => release.name === tag || release.tag_name === tag);
    if (!matches.length && !expectedId) throw failure('DRAFT_MISSING');
    if (matches.length !== 1) throw failure('DRAFT_CONFLICT');
    const [match] = matches;
    checkDraft(match, tag, sha, expectedId ?? match.id);
    const draft = io.read(match.id);
    checkDraft(draft, tag, sha, match.id);
    if (draft.tag_name !== match.tag_name || draft.body !== match.body || draft.updated_at !== match.updated_at) {
      throw failure(afterWrite ? 'DRAFT_READ_ERROR' : 'DRAFT_CONFLICT', 'Release draft changed while inspecting notes');
    }
    if (io.reachableTag(tag) !== sha) {
      throw failure('DRAFT_TARGET', 'Release tag does not resolve to the expected commit on main');
    }
    return { ...draft };
  }

  const before = inspect();
  const body = io.prepare ? io.prepare(before.body) : before.body;
  if (before.body?.includes(formatted) && !equalNotes(before.body, body)) throw failure('DRAFT_NOTES');
  function compare(draft) {
    state.draft = draft.tag_name === tag ? 'verified' : 'mismatch';
    state.notes = equalNotes(draft.body, body) ? 'verified' : 'mismatch';
    if (state.draft === 'mismatch') return state.notes === 'mismatch' ? 'DRAFT_TAG_AND_NOTES' : 'DRAFT_TAG';
    if (state.notes === 'mismatch') return 'DRAFT_NOTES';
  }
  const mismatchBefore = compare(before);
  if (!mismatchBefore) return before;
  if (io.inspectOnly) throw failure(mismatchBefore);
  const patch = {};
  if (state.draft === 'mismatch') patch.tag_name = tag;
  if (state.notes === 'mismatch') patch.body = body;

  const current = inspect(before.id);
  if (current.tag_name !== before.tag_name || current.body !== before.body || current.updated_at !== before.updated_at) {
    throw failure('DRAFT_CONFLICT', 'Release draft changed while preparing notes');
  }
  state.attempts = 1;
  let uncertain = false;
  try { io.patch(before.id, patch); }
  catch (error) {
    if (permission(error)) throw failure('DRAFT_PERMISSION');
    uncertain = true;
  }

  // Poll the original ID directly, even when the paginated inventory is stale.
  // No transport outcome grants a second write within this invocation.
  let mismatch;
  for (const delay of [0, 250, 1000, 2000]) {
    if (delay) io.sleep?.(delay);
    state.draft = state.notes = 'unknown';
    try {
      const updated = io.read(before.id);
      checkDraft(updated, tag, sha, before.id);
      mismatch = compare(updated);
      if (!mismatch) {
        const confirmed = inspect(before.id, true);
        mismatch = compare(confirmed);
        if (!mismatch) return confirmed;
      }
    } catch (error) {
      if (permission(error)) throw failure('DRAFT_PERMISSION');
      if (['DRAFT_TARGET', 'DRAFT_CONFLICT'].includes(error.code)) throw error;
      state.draft = state.notes = 'unknown';
      mismatch = undefined;
    }
  }
  throw failure(uncertain || !mismatch ? 'DRAFT_AMBIGUOUS_WRITE' : mismatch);
}

function run(state) {
  const { RELEASE_TAG: tag } = process.env;
  const repair = process.argv[2] === '--repair-draft';
  if (process.argv.length !== (repair ? 3 : 2)) throw failure('DRAFT_TARGET');
  const sha = repair ? process.env.EXPECTED_SHA : process.env.GITHUB_SHA;
  let version;
  try {
    if (repair) {
      inspectCandidate(tag, sha);
      version = tag.slice(1);
    } else version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  } catch { throw failure('DRAFT_TARGET'); }
  const io = operations(tag, sha, version, state);
  for (const delay of [0, 2, 5, 10, 20]) {
    if (delay) io.sleep(delay * 1000);
    try {
      const draft = bindDraft(tag, sha, version, io);
      console.log(`Verified draft ${draft.id} for ${tag}`);
      return;
    } catch (error) {
      if (error.code !== 'DRAFT_MISSING' || delay === 20 || repair) throw error;
    }
  }
}

export function inspectDraft(tag, sha, state) {
  inspectCandidate(tag, sha);
  const version = tag.slice(1);
  const io = operations(tag, sha, version, state);
  delete io.patch;
  return bindDraft(tag, sha, version, { ...io, inspectOnly: true });
}

function operations(tag, sha, version, state) {
  const repo = process.env.GITHUB_REPOSITORY;
  const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] };
  const api = (path) => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/' + path], options));
  return {
    state, list: listReleases,
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    read: (id) => api('releases/' + id),
    reachableTag(name) {
      let { object } = api('git/ref/tags/' + name);
      if (object.type === 'tag') ({ object } = api('git/tags/' + object.sha));
      if (object.type !== 'commit' || object.sha !== sha) return undefined;
      if (name === isolatedTag) {
        verifyAncestry(name, sha);
        return sha;
      }
      const comparison = api('compare/' + sha + '...main?per_page=1');
      return comparison.merge_base_commit.sha === sha ? sha : undefined;
    },
    prepare(body) {
      if (!generated.test(body)) return body;
      const result = execFileSync(process.execPath, ['scripts/format-release-notes.mjs'], {
        ...options, input: body, env: { ...process.env, RELEASE_VERSION: tag },
      });
      if (!result.includes(formatted)) throw failure('DRAFT_NOTES');
      if (releaseScope(tag, sha, version) === 'artifact-only') {
        try { assertArtifactRelease({ body: result, tag_name: tag, assets: [], draft: true, prerelease: false }, false, tag); }
        catch { throw failure('DRAFT_NOTES'); }
      }
      return result;
    },
    patch(id, patch) {
      execFileSync('gh', ['api', 'repos/' + repo + '/releases/' + id, '--method', 'PATCH', '--input', '-', '--silent'],
        { ...options, input: JSON.stringify(patch) });
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const state = { draft: 'unknown', notes: 'unknown', attempts: 0, failure_code: '' };
  try { run(state); }
  catch (error) {
    state.failure_code = permission(error) ? 'DRAFT_PERMISSION'
      : /^DRAFT_[A-Z_]+$/.test(error.code) ? error.code : 'DRAFT_READ_ERROR';
    console.error(state.failure_code, state.failure_code === 'DRAFT_TARGET'
      ? 'Release tag does not resolve to the expected commit on main' : '');
    process.exitCode = 1;
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    Object.entries(state).map(([key, value]) => key + '=' + value + '\n').join(''));
}
