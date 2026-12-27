import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { auditPackage } from '../audit-installed-package.ts';
import { assessParity, included, observedIdentity } from './feature-parity.mjs';
import { probeVisual, registered } from './visual-smoke.mjs';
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
  if (['version', 'commit', 'tree', 'sha256'].some(key => record[key] !== expected[key])) return record;
  run('npm', ['install', '--registry=https://registry.npmjs.org', '--ignore-scripts', '--no-audit',
    '--no-fund', '--prefix', cwd, pinned], { cwd, env });
  const pkg = join(cwd, 'node_modules', name);
  const dist = join(pkg, 'dist-package');
  const identity = read(join(dist, 'apps/mcp-server/src/build-identity.json'));
  if (identity.commit !== commit || identity.version !== manifest.version) return record;
  const sourcePath = join(cwd, 'nonexistent.mp4');
  run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2',
    '-an', '-c:v', 'libx264', sourcePath], { cwd, env });
  const sourceDigest = hash(readFileSync(sourcePath));
  // Guard both the CLI and its child. Reject absolute workspace imports even
  // when the checkout is readable from the disposable installation.
  copyFileSync(new URL('./visual-smoke.mjs', import.meta.url), join(cwd, 'visual-smoke.mjs'));
  const guard = join(cwd, 'guard.mjs');
  writeFileSync(guard, [
    "import { registerHooks } from 'node:module';",
    "import { confined } from './visual-smoke.mjs';",
    "registerHooks({ resolve(specifier, context, next) {",
    "  const result = next(specifier, context);",
    "  if (!confined(process.env.HOME, result.url)) throw new Error('Nonlocal module');",
    "  return result;",
    "} });",
  ].join('\n'));
  const client = new Client({ name: 'framekit-parity', version: '1' });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError || result.content?.[0]?.type !== 'text') return undefined;
    return JSON.parse(result.content[0].text);
  };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(pkg, 'bin/framekit.mjs'), 'mcp', '--headless'],
      cwd, env: { ...env, NODE_OPTIONS: '--import=' + pathToFileURL(guard).href }, stderr: 'ignore',
    }));
    const { files, tools } = await auditPackage(dist, cursor => client.listTools({ cursor }));
    record.files = Object.keys(files);
    const inventory = read(join(dist, 'runtime-files.json'));
    record.smoke.registered = registered(tools);
    const editor = await call('editor.inspect', {});
    record.smoke.isolated = Boolean(editor?.capabilities?.analyzers && inventory.files.length
      && inventory.files.every(file => Object.hasOwn(files, file)));
    const projectId = 'parity';
    const timeline = { schemaVersion: 1, project: { id: projectId, name: 'Parity' },
      sequence: { id: 'sequence', name: 'Silent', durationTime: { value: '0', timescale: '1' },
        frameDuration: { value: '1', timescale: '30' }, occurrences: [], storyElements: [], captions: [], markers: [] },
      resources: [], revision: { id: 'initial', sequence: 0, timestamp: '2026-01-01T00:00:00.000Z' } };
    const created = await call('headless.project.create', { timeline });
    const registration = await call('headless.media.register', {
      projectId, sourcePath, expectedRevision: created.timeline.revision,
    });
    if (registration?.resource?.sourceDigest !== sourceDigest) return record;
    Object.assign(record.smoke, await probeVisual(call, projectId, registration.resource.id, sourceDigest));
  } catch {
    record.smoke.isolated = false;
  } finally { await client.close(); }
  return record;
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
  root = mkdtempSync(join(tmpdir(), 'framekit-parity-'));
  reason = 'candidate';
  const observed = await inspect(root, resolve(file), expected);
  let qa;
  if (report && report !== '-') {
    try { qa = read(report); }
    catch { /* Absent or unreadable evidence cannot qualify the candidate. */ }
  }
  const candidate = assessParity({ expected, observed, qa });
  const output = { candidate, smoke: observed.smoke, identity: observedIdentity(observed) };
  if (mode) {
    try {
      const archive = await authenticate(root, expected);
      const published = await inspect(root, archive, expected);
      published.authenticated = true;
      output.published = { ...assessParity({ expected, observed, qa, published }), smoke: published.smoke,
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
