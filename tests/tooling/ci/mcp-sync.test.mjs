import assert from 'node:assert/strict';
import test from 'node:test';
import { syncRegistry } from '../../../.github/release/mcp-sync.mjs';

const target = { tag: 'v1.2.3', sha: 'a'.repeat(40) };
const name = '@morshoto/framekit';
const version = '1.2.3';
const pkg = {
  name, version, gitHead: target.sha, mcpName: 'io.github.morshoto/framekit',
  bin: { framekit: 'bin/framekit.mjs' },
  repository: { url: 'git+https://github.com/morshoto/framekit.git' },
  dist: { integrity: 'sha512-' + 'a'.repeat(86) + '==',
    attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } },
};
const npm = { name, versions: { [version]: pkg }, 'dist-tags': { latest: version } };
const entry = server => ({ server,
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } } });

function fixture() {
  const writes = [];
  const waits = [];
  const io = {
    manifest: sha => { assert.equal(sha, target.sha); return {}; },
    npm: () => npm,
    lookup: () => writes.length ? entry(writes[0]) : null,
    publish: record => { writes.push(record); },
    sleep: ms => waits.push(ms),
  };
  return { io, writes, waits, run: (publish = true) => syncRegistry(target, publish, io) };
}

test('waits for exact npm visibility then verifies one listing and skips equivalent recovery', async () => {
  const { io, run, waits, writes } = fixture();
  let reads = 0;
  io.npm = () => ++reads < 3 ? null : npm;
  assert.equal(await run(), 'verified');
  assert.equal(waits.length, 2);
  assert.equal(writes[0].packages[0].version, version);
  assert.equal(await run(), 'unchanged');
  assert.equal(writes.length, 1);
});

test('missing npm version times out without publishing', async () => {
  const { io, run, waits, writes } = fixture();
  io.npm = () => null;
  await assert.rejects(run(), /NPM_TIMEOUT/);
  assert.equal(waits.length, 5);
  assert.equal(writes.length, 0);
});

test('rejects mismatched provenance or ownership before listing', async () => {
  for (const change of [{ license: 'MIT' }, { dependencies: { extra: '1' } }, { gitHead: 'b'.repeat(40) }, { mcpName: 'io.github.other/framekit' }]) {
    const { io, run, writes } = fixture();
    io.npm = () => ({ ...npm, versions: { [version]: { ...pkg, ...change } } });
    await assert.rejects(run(), /NPM_CONFLICT/);
    assert.equal(writes.length, 0);
  }
});

test('dry run and stale npm reruns cannot publish', async () => {
  const { io, run, writes } = fixture();
  assert.equal(await run(false), 'would-publish');
  io.npm = () => ({ ...npm, 'dist-tags': { latest: '1.10.0' },
    versions: { ...npm.versions, '1.10.0': { name, version: '1.10.0' } } });
  assert.equal(await run(), 'stale');
  assert.equal(writes.length, 0);
});

test('rejects conflicting equal or older identities and preserves a newer listing', async () => {
  const { io, run, writes } = fixture();
  await run();
  for (const v of [version, '1.2.2']) {
    io.lookup = () => entry({ ...writes[0], version: v, name: 'io.github.other/framekit' });
    await assert.rejects(run(), /LISTING_CONFLICT/);
  }
  io.lookup = () => entry({ ...writes[0], version: '1.10.0' });
  assert.equal(await run(), 'stale');
  assert.equal(writes.length, 1);
});

test('a lost write response is reconciled from delayed readback without replay', async () => {
  const { io, run, writes } = fixture();
  io.publish = record => { writes.push(record); throw new Error('PRIVATE'); };
  let reads = 0;
  io.lookup = () => writes.length && ++reads > 2 ? entry(writes[0]) : null;
  assert.equal(await run(), 'verified');
  assert.equal(writes.length, 1);
});

test('partial publication needs matching latest and exact readback before success', async () => {
  const { io, run, writes } = fixture();
  io.lookup = (_, v) => writes.length && v === version ? entry(writes[0]) : null;
  await assert.rejects(run(), /READBACK_TIMEOUT/);
  await assert.rejects(run(), /READBACK_TIMEOUT/);
  assert.equal(writes.length, 1);
});

import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
const workflow = name => load(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));

test('only trusted release and isolated manual recovery call registry sync', () => {
  const release = workflow('release').jobs['registry-sync'];
  assert.deepEqual(release.needs, ['resolve', 'verify-provenance']);
  assert.match(release.if, /needs.verify-provenance.result == 'success'/);
  assert.equal(release['continue-on-error'], true);
  const manual = workflow('deploy-npm-manual');
  for (const mode of ['registry-dry-run', 'registry-only']) {
    assert.ok(manual.on.workflow_dispatch.inputs.mode.options.includes(mode));
    assert.ok(manual.jobs.inspect.if.includes(mode));
    assert.ok(manual.jobs['recovery-report'].if.includes(mode));
  }
  for (const job of [release, manual.jobs['registry-only'], manual.jobs['registry-dry-run']]) {
    assert.match(job.if, /github.ref == 'refs\/heads\/main'/);
    assert.equal(job.steps[0].with['persist-credentials'], false);
    assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
    assert.equal(job.steps.at(-1).run, 'node .github/release/mcp-recovery.mjs');
    assert.equal(job.permissions.contents, 'read');
    assert.doesNotMatch(JSON.stringify(job), /npm publish|actions: write|git push|secrets\./);
  }
  assert.deepEqual(manual.jobs['registry-dry-run'].permissions, { contents: 'read' });
  for (const job of [release, manual.jobs['registry-only']]) {
    assert.equal(job.permissions['id-token'], 'write');
    assert.equal(job.concurrency.group, 'framekit-mcp-registry');
    assert.equal(job.steps.at(-1).env.APPROVED_TARGET, '${{ vars.MCP_REGISTRY_APPROVED_TARGET }}');
  }
});

test('registry-only recovery binds approval to the public release and never leaks failures', async () => {
  const { recover } = await import('../../../.github/release/mcp-recovery.mjs');
  const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'morshoto/framekit',
    RELEASE_TAG: target.tag, EXPECTED_SHA: target.sha, MODE: 'registry-only',
    APPROVED_TARGET: target.tag + '@' + target.sha, CONFIRM_PUBLISH: 'false' };
  const { io, writes } = fixture();
  io.resolve = () => ({ ...target, release: { draft: false } });
  for (const change of [{ APPROVED_TARGET: '' }, { EXPECTED_SHA: '' }, { CONFIRM_PUBLISH: 'true' },
    { GITHUB_REF: 'refs/heads/other' }, { GITHUB_REPOSITORY: 'other/framekit' }]) {
    await assert.rejects(recover({ ...env, ...change }, io));
  }
  await assert.rejects(recover(env, { ...io, resolve: () => ({ ...target, release: { draft: true } }) }));
  assert.equal(await recover({ ...env, MODE: 'registry-dry-run' }, io), 'would-publish');
  assert.equal(await recover({ ...env, MODE: 'release', APPROVED_TARGET: '' }, io), 'would-publish');
  assert.equal(writes.length, 0);
  assert.equal(await recover(env, io), 'verified');
  assert.equal(await recover(env, io), 'unchanged');
  assert.equal(writes.length, 1);
});

test('advances a valid older listing and rejects an equal version with changed arguments', async () => {
  const { candidate } = await import('../../../scripts/mcp-registry.mjs');
  const { io, run, writes } = fixture();
  const previous = candidate({ ...pkg, version: '1.2.2' }, '1.2.2');
  io.lookup = (_, v) => writes.length ? entry(writes[0]) : v === 'latest' ? entry(previous) : null;
  assert.equal(await run(), 'verified');
  writes[0].packages[0].packageArguments.pop();
  await assert.rejects(run(), /LISTING_CONFLICT/);
  assert.equal(writes.length, 1);
});

test('trusted checkout can run registry recovery without installing dependencies or echoing input', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, copyFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const cwd = mkdtempSync(join(tmpdir(), 'registry-recovery-'));
  try {
    for (const dir of ['scripts/build', '.github/release']) mkdirSync(join(cwd, dir), { recursive: true });
    for (const file of ['package.json', 'scripts/build/source-instructions.mjs', 'scripts/mcp-registry.mjs', 'scripts/mcp-version.mjs',
      ...['mcp-recovery', 'mcp-sync', 'manual-deploy', 'recovery-inputs', 'scope', 'target', 'ancestry'].map(name => '.github/release/' + name + '.mjs')]) {
      copyFileSync(file, join(cwd, file));
    }
    const result = spawnSync(process.execPath, ['.github/release/mcp-recovery.mjs'], {
      cwd, encoding: 'utf8', env: { GITHUB_STEP_SUMMARY: 'summary', RELEASE_TAG: 'UNTRUSTED_TAG' },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /INVALID_TARGET/);
    assert.doesNotMatch(result.stdout + readFileSync(join(cwd, 'summary'), 'utf8'), /UNTRUSTED_TAG/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('transient npm failures retry while registry outages never imply absence', async () => {
  const { io, run, writes } = fixture();
  let calls = 0;
  io.npm = () => {
    if (++calls === 1) throw Error('PRIVATE');
    return npm;
  };
  io.lookup = () => { throw Error('PRIVATE'); };
  await assert.rejects(run(), /LOOKUP_FAILED/);
  assert.equal(calls, 2);
  assert.equal(writes.length, 0);
});
