import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = 'morshoto/framekit';
const predicate = 'https://github.com/morshoto/framekit/release/v1';

export function boundArchive(results, target, digest) {
  return results.some(({ verificationResult }) => {
    const statement = verificationResult?.statement;
    const binding = statement?.predicate;
    return statement?.predicateType === predicate && binding?.tag === target.tag
      && binding.commit === target.commit && binding.repository === repo
      && statement.subject?.some(subject => subject.name === target.name && subject.digest?.sha256 === digest);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_TAG: tag, RELEASE_SHA: commit, GITHUB_SHA: workflow } = process.env;
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || ![commit, workflow].every(sha => /^[a-f0-9]{40}$/.test(sha))) {
    throw new Error('Invalid archive verification target');
  }
  const names = ['FramekitFinalCutWorkflow-' + tag.slice(1) + '.zip'];
  if (process.argv[2] === 'true') names.push('framekit-' + tag.slice(1) + '.mcpb');
  const dir = mkdtempSync(join(tmpdir(), 'framekit-attestation-'));
  try {
    for (const name of names) {
      const file = join(dir, name);
      execFileSync('gh', ['release', 'download', tag, '--repo', repo, '--pattern', name, '--dir', dir]);
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
      const results = JSON.parse(execFileSync('gh', ['attestation', 'verify', file, '--repo', repo,
        '--cert-identity', 'https://github.com/' + repo + '/.github/workflows/release.yml@refs/heads/main',
        '--source-digest', workflow, '--predicate-type', predicate, '--format', 'json'], { encoding: 'utf8' }));
      if (!boundArchive(results, { name, tag, commit }, digest)) throw new Error('Archive release binding mismatch');
      console.log(JSON.stringify({ name, tag, commit, digest, authenticated: true }));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
