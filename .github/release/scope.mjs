import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const artifactNotes = 'Framekit v0.3.2 ships the headless npm package only. Preview and approve edits, render video locally and export versioned FCPXML. Review supported external changes and restore saved Framekit revisions. No Native Workflow Extension or production telemetry is included. Live Final Cut import, editing, Undo and round trips remain unverified.';

export function releaseScope(tag, sha, version, expected) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)
      || tag !== 'v' + version || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid release identity');
  const scope = tag === 'v0.3.2' ? 'artifact-only' : 'full';
  if (expected !== undefined && expected !== scope) throw new Error('Conflicting release scope');
  return scope;
}

export function assertPackageFiles(files) {
  const allowed = /^package\/(?:package\.json|README(?:\.ja)?\.md|bin\/[\w-]+\.mjs|dist-package\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts|mjs|py|json))$/;
  if (!files.includes('package/package.json') || !files.includes('package/bin/framekit.mjs')
      || !files.includes('package/dist-package/apps/mcp-server/src/main.js')
      || files.some((file) => !allowed.test(file))) throw new Error('Unexpected artifact-only package contents');
}

// Once GitHub is public, a registry miss is a conflict, never a reason to publish again.
export function checkPublicationState(release, published) {
  if (published !== 'true' && !(published === 'false' && release.draft === true)) {
    throw new Error('Cannot confirm existing npm publication for this release');
  }
}

export function assertArtifactRelease(release, requirePublic) {
  const body = release?.body?.replaceAll('\r\n', '\n') ?? '';
  const header = '<!-- Framekit formatted release notes -->\n\n## Summary\n\n' + artifactNotes + '\n\n## Changelog\n';
  const generated = body.replace(/^<!-- Release notes generated(?: using configuration in \.github\/release\.yml at (?:[a-f0-9]{40}|main))? -->\n\n/, '');
  if (release?.tag_name !== 'v0.3.2' || release.prerelease !== false
      || typeof release.draft !== 'boolean' || (requirePublic && release.draft)
      || !Array.isArray(release.assets) || release.assets.length !== 0
      || !generated.startsWith(header) || generated.match(/^## Summary\s*$/gm)?.length !== 1) {
    throw new Error('Expected v0.3.2 with artifact-only notes and no release attachments');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_TAG: tag, RELEASE_SHA: sha, RELEASE_SCOPE: scope, RELEASE_ID: id, GITHUB_REPOSITORY: repo } = process.env;
  const candidate = JSON.parse(readFileSync('package.json', 'utf8'));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!scope || head !== sha || candidate.name !== '@morshoto/framekit') throw new Error('Unexpected release checkout');
  if (releaseScope(tag, sha, candidate.version, scope) === 'artifact-only') {
    if (process.argv[2] === 'package') {
      const files = execFileSync('tar', ['-tzf', process.argv[3]], { encoding: 'utf8' });
      assertPackageFiles(files.trimEnd().split('\n'));
    }
    const release = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/releases/${id}`], { encoding: 'utf8' }));
    if (process.argv[2] === 'package') checkPublicationState(release, process.env.NPM_PUBLISHED);
    assertArtifactRelease(release, process.argv[2] === 'public');
  }
}
