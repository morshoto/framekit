import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Keep historical approvals and add reviewed, exact-tag native exceptions here.
// Workflow inputs can check the resolved scope but cannot change it.
const releases = [
  { tag: 'v0.3.2', scope: 'artifact-only' },
  { tag: 'v0.3.3', scope: 'artifact-only' },
  { tag: 'v0.3.4', scope: 'artifact-only' },
];

export function checkPolicy(record, tag, expected) {
  if (!record || record.tag !== tag || !['artifact-only', 'full'].includes(record.scope)) {
    throw new Error('Unapproved release scope');
  }
  if (expected !== undefined && expected !== record.scope) throw new Error('Conflicting release scope');
  return record.scope;
}

// Release jobs run before dependency installation. Parse canonical stable
// tags here so prereleases and build metadata never inherit the default.
export function policyFor(tag, records) {
  const version = typeof tag === 'string' && /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
  if (!version) return undefined;
  const parts = version.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) return undefined;
  const matches = records.filter((entry) => entry.tag === tag);
  if (matches.length > 1) throw new Error('Duplicate release policy');
  if (matches.length === 1) return matches[0];

  const [major, minor, patch] = parts;
  if (major === 0 && (minor < 3 || (minor === 3 && patch < 5))) return undefined;
  return { tag, scope: 'artifact-only' };
}

export function approvedScope(tag, expected) {
  return checkPolicy(policyFor(tag, releases), tag, expected);
}

// Keep the legacy v0.1.6 provenance fixture verifiable. This read-only
// assessment never grants an authorization to create tags or deploy.
export function verificationScope(tag) {
  if (tag === 'v0.1.6') return 'full';
  const record = policyFor(tag, releases);
  return record && checkPolicy(record, tag);
}

export function artifactNotesFor(tag) {
  if (verificationScope(tag) !== 'artifact-only') return undefined;
  return `Framekit ${tag} ships the headless npm package only. Preview and approve edits, render video locally and export versioned FCPXML. Review supported external changes and restore saved Framekit revisions. No Native Workflow Extension or production telemetry is included. Live Final Cut import, editing, Undo and round trips remain unverified.`;
}

function checkCommit(sha) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || /^0+$/.test(sha)) {
    throw new Error('Invalid release identity');
  }
}

export function releaseScope(tag, sha, version, expected) {
  checkCommit(sha);
  if (typeof version !== 'string' || tag !== 'v' + version) throw new Error('Invalid release identity');
  return approvedScope(tag, expected);
}

export function inspectCandidate(tag, sha) {
  checkCommit(sha);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('rev-parse', '--verify', sha + '^{commit}') !== sha) throw new Error('Expected exact commit');
  const manifest = JSON.parse(git('show', sha + ':package.json'));
  const plugin = JSON.parse(git('show', sha + ':plugins/framekit/.codex-plugin/plugin.json'));
  if (manifest.name !== '@morshoto/framekit' || plugin.name !== 'framekit' || plugin.version !== manifest.version) {
    throw new Error('Mismatched package or plugin identity');
  }
  return releaseScope(tag, sha, manifest.version);
}

export function assertPackageFiles(files) {
  const allowed = /^package\/(?:package\.json|README(?:\.ja)?\.md|bin\/[\w-]+\.mjs|dist-package\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts|mjs|py|json))$/;
  if (new Set(files).size !== files.length || !files.includes('package/package.json') || !files.includes('package/bin/framekit.mjs')
      || !files.includes('package/dist-package/apps/mcp-server/src/main.js')
      || files.some((file) => !allowed.test(file))) throw new Error('Unexpected artifact-only package contents');
}

export function assertArtifactPackage(archive, tag, sha) {
  const tar = (...args) => execFileSync('tar', args, { encoding: 'utf8' });
  assertPackageFiles(tar('-tzf', archive).trimEnd().split('\n'));
  const manifest = JSON.parse(tar('-xOzf', archive, 'package/package.json'));
  const build = JSON.parse(tar('-xOzf', archive, 'package/dist-package/apps/mcp-server/src/build-identity.json'));
  releaseScope(tag, sha, manifest.version, 'artifact-only');
  if (manifest.name !== '@morshoto/framekit' || manifest.gitHead !== sha
      || build.schemaVersion !== 1 || build.version !== manifest.version || build.commit !== sha) {
    throw new Error('Conflicting tarball identity');
  }
}

// Once GitHub is public, a registry miss is a conflict, never a reason to publish again.
export function checkPublicationState(release, published) {
  if (published !== 'true' && !(published === 'false' && release.draft === true)) {
    throw new Error('Cannot confirm existing npm publication for this release');
  }
}

export function assertArtifactRelease(release, requirePublic, tag) {
  approvedScope(tag, 'artifact-only');
  const body = release?.body?.replaceAll('\r\n', '\n') ?? '';
  const header = '<!-- Framekit formatted release notes -->\n\n## Summary\n\n' + artifactNotesFor(tag) + '\n\n## Changelog\n';
  const generated = body.replace(/^<!-- Release notes generated(?: using configuration in \.github\/release\.yml at (?:[a-f0-9]{40}|main))? -->\n\n/, '');
  if (release?.tag_name !== tag || release.prerelease !== false
      || typeof release.draft !== 'boolean' || (requirePublic && release.draft)
      || !Array.isArray(release.assets) || release.assets.length !== 0
      || !generated.startsWith(header) || generated.match(/^## Summary\s*$/gm)?.length !== 1) {
    throw new Error(`Expected ${tag} with artifact-only notes and no release attachments`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, arg, commit] = process.argv.slice(2);
  if (mode === '--help') {
    console.log('Offline: node .github/release/scope.mjs inspect <tag> <40-hex-commit>\nReads package and plugin versions from Git. No tag, credentials or publication required.');
    process.exit(0);
  }
  if (mode === 'inspect' || mode === 'plan') {
    const { tag, commit_sha: sha } = mode === 'plan'
      ? JSON.parse(process.env.TAGPR_PLAN) : { tag: arg, commit_sha: commit };
    if (mode === 'plan' && sha !== process.env.GITHUB_SHA) throw new Error('Unexpected tagpr commit');
    const checked = inspectCandidate(tag, sha);
    if (mode === 'plan' && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `scope=${checked}\n`);
    console.log(`${tag} ${sha} ${checked}`);
    process.exit(0);
  }
  if (![undefined, 'candidate', 'package', 'public'].includes(mode)) throw new Error('Unknown release scope check');
  const { RELEASE_TAG: tag, RELEASE_SHA: sha, RELEASE_SCOPE: scope, RELEASE_ID: id, GITHUB_REPOSITORY: repo } = process.env;
  const candidate = JSON.parse(readFileSync('package.json', 'utf8'));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!scope || head !== sha || candidate.name !== '@morshoto/framekit') throw new Error('Unexpected release checkout');
  if (releaseScope(tag, sha, candidate.version, scope) === 'artifact-only') {
    if (mode === 'package' || mode === 'candidate') assertArtifactPackage(arg, tag, sha);
    const release = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/releases/${id}`], { encoding: 'utf8' }));
    if (mode === 'package') checkPublicationState(release, process.env.NPM_PUBLISHED);
    if (String(release.id) !== id || release.target_commitish !== sha) throw new Error('Conflicting release target');
    assertArtifactRelease(release, mode === 'public', tag);
    if (mode === 'candidate') appendFileSync(process.env.GITHUB_OUTPUT,
      'assets=NOT_REQUIRED\nallow_absence=' + (release.draft || process.env.AUTHORIZED_RECOVERY === 'true') + '\n');
  } else if (mode === 'candidate') {
    const release = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/releases/${id}`], { encoding: 'utf8', stdio: 'pipe' }));
    if (String(release.id) !== id || release.target_commitish !== sha || release.tag_name !== tag
        || release.prerelease !== false || typeof release.draft !== 'boolean') throw new Error('Conflicting release target');
    appendFileSync(process.env.GITHUB_OUTPUT, 'allow_absence=' + (release.draft || process.env.AUTHORIZED_RECOVERY === 'true') + '\n');
  }
}
