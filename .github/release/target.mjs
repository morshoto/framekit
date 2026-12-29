import { isolatedTag, verifyAncestry } from './ancestry.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { validateRecoveryInputs } from './recovery-inputs.mjs';
import { assertArtifactRelease, inspectCandidate } from './scope.mjs';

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
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(json).flat();
}

export function resolveRelease(requestedTag, expectedSha = '') {
  const resolveTag = (tag) => {
    try {
      const sha = execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      verifyAncestry(tag, sha);
      return sha;
    } catch (error) {
      // Never fall through to another draft when the isolated target cannot be verified.
      if (tag === isolatedTag) throw error;
      if (error.status === 1 || error.status === 128) return undefined;
      throw error;
    }
  };
  const releases = listReleases();
  const { id, tag, sha } = selectRelease(releases, requestedTag, resolveTag);
  if (tag === isolatedTag && (requestedTag !== tag || expectedSha !== sha)) throw new Error('Explicit isolated target required');
  if (expectedSha && sha !== expectedSha) throw new Error('RECOVERY_INVALID_SHA');
  const scope = inspectCandidate(tag, sha);
  const release = releases.find((entry) => entry.id === id);
  if (!Number.isSafeInteger(id) || id <= 0 || release.target_commitish !== sha || release.tag_name !== tag) {
    throw new Error('Conflicting release target');
  }
  if (scope === 'artifact-only') assertArtifactRelease(release, false, tag);
  return { id, tag, sha, scope, release };
}

export function authorizeDispatch({ attach_mcpb = false, ...input }, ref) {
  const manual = input.mode !== undefined && input.mode !== '';
  // MCPB publication is a typed, explicitly tagged regular-release opt-in.
  if (typeof attach_mcpb !== 'boolean' || (attach_mcpb && (manual || !input.release_tag))) {
    throw new Error('RECOVERY_INVALID_MCPB');
  }
  if (manual && (!input.expected_sha || !input.caller_run_id || !input.release_tag)) throw new Error('RECOVERY_INVALID_LINK');
  if (!manual && input.caller_run_id) throw new Error('RECOVERY_INVALID_LINK');
  const request = validateRecoveryInputs({
    ...input, mode: input.mode || 'resume-release', release_tag: input.release_tag || 'v0.0.0',
  }, ref);
  if (!request.confirm_publish) throw new Error('RECOVERY_INVALID_CONFIRMATION');
  return manual;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(process.env.DISPATCH_INPUTS);
  const manual = authorizeDispatch(input, process.env.GITHUB_REF);
  if (process.argv[2] === '--validate') process.exit(0);
  const { id, tag, sha, scope, release } = resolveRelease(input.release_tag, input.expected_sha);
  appendFileSync(process.env.GITHUB_OUTPUT, 'draft=' + (release.draft ? 'VERIFIED' : 'PUBLIC') + '\n');
  if (scope === 'artifact-only') appendFileSync(process.env.GITHUB_OUTPUT, 'notes=VERIFIED\n');
  appendFileSync(process.env.GITHUB_OUTPUT, 'recovery=' + manual + '\n');
  appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope}\nid=${id}\ntag=${tag}\nsha=${sha}\n`);
  const summary = `Release target: ${tag} (${sha})\n\n`;
  console.log(summary);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
