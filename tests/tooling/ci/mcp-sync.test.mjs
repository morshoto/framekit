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
  for (const change of [{ gitHead: 'b'.repeat(40) }, { mcpName: 'io.github.other/framekit' }]) {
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
