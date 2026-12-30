import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { auditPackage } from '../audit-installed-package.ts';
import { assessParity, included, observedIdentity, pathVerified, publicSmokeTarget, semanticPaths } from './feature-parity.mjs';
import { probeVisual, registered } from './visual-smoke.mjs';
import { probeReview } from './semantic-review.mjs';
import { authenticate } from './public-origin.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (cmd, args, options = {}) => execFileSync(cmd, args, {
  timeout: 180_000, stdio: 'pipe', encoding: 'utf8', ...options,
}).trim();
const git = (...args) => run('git', args);
const name = '@morshoto/framekit';

async function inspect(root, archive, expected) {
  const cwd = realpathSync(mkdtempSync(join(root, 'client-')));
  const env = { HOME: cwd, PATH: process.env.PATH, FRAMEKIT_AUTO_CONNECT: '0', FRAMEKIT_TELEMETRY_MODE: 'off' };
  const bytes = readFileSync(archive);
  const sha256 = hash(bytes);
  const pinned = join(cwd, 'candidate.tgz');
  writeFileSync(pinned, bytes);
  const manifest = JSON.parse(run('tar', ['-xOzf', pinned, 'package/package.json'], { cwd, env }));
  if (manifest.name !== name || !/^[a-f0-9]{40}$/.test(manifest.gitHead)) throw new Error('package');
  const commit = manifest.gitHead;
  let tree;
  try { tree = git('rev-parse', '--verify', commit + '^{tree}'); }
  catch { /* Keep the archive identity even when its Git object is unavailable. */ }
  const record = {
    version: manifest.version, commit, tree,
    sha256, platform: process.platform + '-' + process.arch,
    included: expected.changes.map(change => included(process.cwd(), commit, change)),
    files: [], smoke: {},
  };
  // Report drift without executing the wrong candidate.
  if (['version', 'commit', 'tree', 'sha256', 'platform'].some(key => record[key] !== expected[key])) return record;
  run('npm', ['install', '--registry=https://registry.npmjs.org', '--ignore-scripts', '--no-audit',
    '--no-fund', '--prefix', cwd, pinned], { cwd, env });
  const pkg = join(cwd, 'node_modules', name);
  const dist = join(pkg, 'dist-package');
  const identity = read(join(dist, 'apps/mcp-server/src/build-identity.json'));
  if (identity.commit !== commit || identity.version !== manifest.version) return record;
  const unpacked = mkdtempSync(join(root, 'reference-'));
  run('tar', ['-xzf', pinned, '-C', unpacked], { cwd, env });
  record.installed = packageDigest(join(unpacked, 'package'));
  record.paths = {};
  for (const name of Object.keys(semanticPaths)) {
    const path = { ...observedIdentity(record), status: 'BLOCKED', checks: {} };
    record.paths[name] = path;
    try {
      await inspectPath(root, pkg, name, record, path);
      path.status = pathVerified(name, path, record) ? 'PASS' : 'FAIL';
    } catch {
      // Keep partial checks, never include exceptions containing local paths.
      path.status = 'BLOCKED';
    }
  }
  const { analysis, visualReview, planning } = record.paths.providerBased.checks;
  record.smoke = { analysis, visualReview, planning };
  for (const key of ['registered', 'isolated']) {
    record.smoke[key] = Object.values(record.paths).every(path => path.checks[key] === true);
  }
  record.semanticGate = Object.values(record.paths).every(path => path.status === 'PASS');
  return record;
}

function packageDigest(directory) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(file => !file.isDirectory()).map(file => {
      if (!file.isFile()) throw new Error('Non-regular package file');
      const absolute = join(file.parentPath, file.name);
      return [absolute.slice(directory.length + 1), hash(readFileSync(absolute))];
    }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return hash(JSON.stringify(files));
}

async function inspectPath(root, pkg, name, record, path) {
  const cwd = realpathSync(mkdtempSync(join(root, 'session-')));
  const dist = join(pkg, 'dist-package');
  const checks = path.checks;
  const agent = name === 'agentBased';
  const configured = name === 'providerBased';
  const env = { HOME: cwd, PATH: process.env.PATH, FRAMEKIT_AUTO_CONNECT: '0', FRAMEKIT_TELEMETRY_MODE: 'off',
    FRAMEKIT_STATE_DIR: join(cwd, 'state'), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '0',
    FRAMEKIT_VISUAL_REVIEW: agent ? 'agent' : 'local-review' };
  if (configured) {
    const command = join(cwd, 'color-provider.mjs');
    copyFileSync(new URL('./color-provider.mjs', import.meta.url), command);
    chmodSync(command, 0o700);
    Object.assign(env, { FRAMEKIT_VISUAL_ANALYZER: command, FRAMEKIT_VISUAL_ANALYZER_VERSION: '1',
      FRAMEKIT_VISUAL_ANALYZER_MODEL_ID: 'rgb-red-v1' });
  }
  path.installed = packageDigest(pkg);
  if (path.installed !== record.installed) return;
  // Guard both the CLI and its child. Reject absolute workspace imports even
  // when the checkout is readable from the disposable installation.
  copyFileSync(new URL('./visual-smoke.mjs', import.meta.url), join(cwd, 'visual-smoke.mjs'));
  const guard = join(cwd, 'guard.mjs');
  writeFileSync(guard, [
    "import { registerHooks } from 'node:module';",
    "import { confined } from './visual-smoke.mjs';",
    "registerHooks({ resolve(specifier, context, next) {",
    "  const result = next(specifier, context);",
    "  if (!confined(process.env.HOME, result.url) && !confined(process.env.PARITY_MODULES, result.url)) throw new Error('Nonlocal module');",
    "  return result;",
    "} });",
  ].join('\n'));
  const client = new Client({ name: 'framekit-parity', version: '1' });
  const call = async (name, args, mode) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.content?.[0]?.type !== 'text') throw new Error('Missing response');
    const data = JSON.parse(result.content[0].text);
    if (mode === 'stale') return result.isError === true && data.code === 'VISUAL_STALE';
    if (result.isError || (!agent && result.content.length !== 1)) throw new Error('Invalid response');
    return mode === 'images' ? { data, images: result.content.slice(1) } : data;
  };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(pkg, 'bin/framekit.mjs'), 'mcp', '--headless'],
      cwd, env: { ...env, PARITY_MODULES: resolve(pkg, '../..'), NODE_OPTIONS: '--import=' + pathToFileURL(guard).href }, stderr: 'ignore',
    }));
    const { files, tools } = await auditPackage(dist, cursor => client.listTools({ cursor }));
    const info = await call('connection.status', { runtimeOnly: true });
    if (client.getServerVersion()?.version === record.version && info.server.commit === record.commit && info.server.version === record.version) {
      path.runtime = { commit: info.server.commit, version: info.server.version };
    }
    path.provider = ['configured', 'unconfigured'].includes(info.providers.visual.status)
      ? info.providers.visual.status : 'unknown';
    path.sharing = ['agent', 'local-review'].includes(info.imageSharing) ? info.imageSharing : 'unknown';
    record.files = Object.keys(files);
    const inventory = read(join(dist, 'runtime-files.json'));
    checks.registered = registered(tools);
    const editor = await call('editor.inspect', {});
    checks.isolated = Boolean(editor?.capabilities?.analyzers && inventory.files.length
      && inventory.files.every(file => Object.hasOwn(files, file)));
    const projectId = 'parity';
    const timeline = { schemaVersion: 1, project: { id: projectId, name: 'Parity' },
      sequence: { id: 'sequence', name: 'Silent', durationTime: { value: '0', timescale: '1' },
        frameDuration: { value: '1', timescale: '30' }, occurrences: [], storyElements: [], captions: [], markers: [] },
      resources: [], revision: { id: 'initial', sequence: 0, timestamp: '2026-01-01T00:00:00.000Z' } };
    const created = await call('headless.project.create', { timeline });
    let revision = created.timeline.revision;
    async function register(filename, filter) {
      const sourcePath = join(cwd, filename);
      run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', filter, '-an', '-c:v', 'libx264', sourcePath], { cwd, env });
      const sourceDigest = hash(readFileSync(sourcePath));
      const { resource, project } = await call('headless.media.register', { projectId, sourcePath, expectedRevision: revision });
      if (resource.sourceDigest !== sourceDigest) throw new Error('Registration mismatch');
      revision = project.timeline.revision;
      return { mediaId: resource.id, sourceDigest };
    }
    const blue = 'color=blue:size=320x180:rate=30:duration=2';
    const red = 'color=red:size=320x180:rate=30:duration=2';
    const other = !configured && (await register('other.mp4', blue)).mediaId;
    const { mediaId, sourceDigest } = await register('nonexistent.mp4',
      configured ? red + ",drawbox=color=blue:t=fill:enable='gte(t,1)'" : red);
    if (configured) {
      Object.assign(checks, await probeVisual(call, projectId, mediaId, sourceDigest, true));
      checks.indexed &&= info.providers.visual.version === '1';
    } else {
      await probeReview(call, checks, { projectId, mediaId, sourceDigest, revision, other, cwd, agent });
      checks.discovery &&= info.signalAnalysis === 'configured' && info.imageRetrieval === 'configured';
    }
  } finally {
    await client.close();
    if (packageDigest(pkg) !== path.installed) checks.isolated = false;
  }
}

const [manifest, file, report, mode] = process.argv.slice(2);
let reason = 'manifest';
let root;
try {
  const expected = read(manifest);
  if (!/^[a-f0-9]{40}$/.test(expected.commit) || !/^[a-f0-9]{40}$/.test(expected.tree)
      || !/^[a-f0-9]{64}$/.test(expected.sha256) || !/^\d+\.\d+\.\d+$/.test(expected.version)
      || !Array.isArray(expected.changes) || !Array.isArray(expected.modules)
      || !file || (mode && mode !== '--published')) throw new Error();
  const publicTarget = mode && publicSmokeTarget(expected);
  root = mkdtempSync(join(tmpdir(), 'framekit-parity-'));
  reason = 'candidate';
  const observed = await inspect(root, resolve(file), expected);
  let qa;
  if (report && report !== '-') {
    try { qa = read(report); }
    catch { /* Absent or unreadable evidence cannot qualify the candidate. */ }
  }
  const candidate = assessParity({ expected, observed, qa });
  const output = { candidate, semanticGate: observed.semanticGate === true, paths: observed.paths, smoke: observed.smoke, identity: observedIdentity(observed) };
  if (mode) {
    try {
      const archive = await authenticate(root, expected);
      const published = await inspect(root, archive, publicTarget);
      published.authenticated = true;
      output.published = { ...assessParity({ expected, observed, qa, published }), smoke: published.smoke,
        semanticGate: published.semanticGate === true, paths: published.paths,
        identity: observedIdentity(published), sha256: published.sha256, authenticated: true };
    } catch {
      output.published = { status: 'BLOCKED', reason: 'published origin or installation', authenticated: false };
    }
  }
  console.log(JSON.stringify(output, null, 2));
  if (candidate.status !== 'PASS' || (mode && output.published.status !== 'PASS')) process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ status: 'BLOCKED', reason }));
  process.exitCode = 1;
} finally {
  if (root) rmSync(root, { recursive: true, force: true });
}
