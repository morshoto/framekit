import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createReceiver } from './receiver.mjs';
import { inspectXml } from './verify.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'share-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'output.fcpxml');
}

test('checks XML syntax and independently expected digest', async t => {
  const path = await fixture(t);
  const xml = '<fcpxml version="1.11"><resources/></fcpxml>';
  await writeFile(path, xml);
  const result = await inspectXml(path, digest(xml));
  assert.equal(result.digestMatches, true);
  assert.equal(result.wellFormedFcpxml, true);
  assert.equal(result.targetVerified, false);
  await writeFile(path, xml.replace('1.11', '1.10'));
  assert.equal((await inspectXml(path, digest(xml))).digestMatches, false);
});

test('rejects malformed XML and a different root independently of digest', async t => {
  const path = await fixture(t);
  for (const xml of ['<fcpxml><broken></fcpxml>', '<not-fcpxml/>', '<fcpxml/><fcpxml/>']) {
    await writeFile(path, xml);
    const result = await inspectXml(path, digest(xml));
    assert.equal(result.digestMatches, true);
    assert.equal(result.wellFormedFcpxml, false);
  }
});

test('rejects missing files, symlinks, and invalid expected digests', async t => {
  const path = await fixture(t);
  await assert.rejects(inspectXml(path, 'a'.repeat(64)));
  await writeFile(`${path}.actual`, '<fcpxml/>');
  await symlink(`${path}.actual`, path);
  await assert.rejects(inspectXml(path, 'a'.repeat(64)), /symlink/);
  await assert.rejects(inspectXml(path, 'not-a-hash'), /digest/);
});


test('independent inspection detects changed bytes after a mock callback', async t => {
  const path = await fixture(t);
  const receiver = await createReceiver(dirname(path));
  const asset = await receiver.create('Example');
  const output = join(asset.directory, 'Example.fcpxml');
  const expected = '<fcpxml version="1.11"><resources/></fcpxml>';
  await writeFile(output, expected);
  const receipt = await receiver.complete(asset.id, [output]);
  assert.equal(receipt.files[0].sha256, digest(expected));
  assert.equal((await inspectXml(output, digest(expected))).digestMatches, true);
  await writeFile(output, expected.replace('1.11', '1.10'));
  assert.equal((await inspectXml(output, digest(expected))).digestMatches, false);
  assert.equal((await receiver.get(asset.id)).state, 'observed');
});

test('rejects a FIFO without waiting for a writer', { skip: process.platform === 'win32' }, async t => {
  const path = await fixture(t);
  const run = promisify(execFile);
  await run('mkfifo', [path]);
  const probe = `
    import assert from 'node:assert/strict';
    import { inspectXml } from './verify.mjs';
    await assert.rejects(inspectXml(process.argv[1], 'a'.repeat(64)), /invalid output/);
  `;
  await run(process.execPath, ['--input-type=module', '-e', probe, path], {
    cwd: new URL('.', import.meta.url), timeout: 5000, killSignal: 'SIGKILL',
  });
});

test('checks original UTF-8 and XML syntax independently of matching bytes', async t => {
  const path = await fixture(t);
  const malformed = Buffer.concat([Buffer.from('<fcpxml>'), Buffer.from([0xff]), Buffer.from('</fcpxml>')]);
  for (const [input, expected] of [
    [malformed, false],
    ['<fcpxml>\uFFFD</fcpxml>', true],
    ['<fcpxml>&#0;</fcpxml>', false],
    ['<fcpxml>&unknown;</fcpxml>', false],
    ['<fcpxml>&amp;&#x41;</fcpxml>', true],
    ['<?example test?><fcpxml/>', true],
    ['<fcpxml/><?example test?>', true],
  ]) {
    await t.test(Buffer.isBuffer(input) ? 'invalid UTF-8' : input, async () => {
      await writeFile(path, input);
      const result = await inspectXml(path, digest(input));
      assert.equal(result.digestMatches, true);
      assert.equal(result.wellFormedFcpxml, expected);
    });
  }
});

test('only one UTF-8 byte-order mark is permitted', async t => {
  const path = await fixture(t);
  for (const count of [0, 1, 2]) {
    const xml = '\uFEFF'.repeat(count) + '<fcpxml/>';
    await writeFile(path, xml);
    const result = await inspectXml(path, digest(xml));
    assert.equal(result.digestMatches, true);
    assert.equal(result.wellFormedFcpxml, count <= 1);
  }
});

test('reports unsupported DTDs without evaluating declarations', async t => {
  const path = await fixture(t);
  for (const xml of [
    '<!DOCTYPE fcpxml [<!ENTITY e "x">]><fcpxml>&e;</fcpxml>',
    '<!DOCTYPE fcpxml SYSTEM "unavailable.dtd"><fcpxml/>',
  ]) {
    await writeFile(path, xml);
    const result = await inspectXml(path, digest(xml));
    assert.equal(result.digestMatches, true);
    assert.equal(result.wellFormedFcpxml, null);
    assert.equal(result.unsupported, 'dtd');
  }
  const plain = '<!DOCTYPE fcpxml><fcpxml/>';
  await writeFile(path, plain);
  assert.equal((await inspectXml(path, digest(plain))).wellFormedFcpxml, true);
});

test('short reads stop at the original size plus one growth byte', async () => {
  const { readSnapshot } = await import('./verify.mjs');
  let offset = 0;
  const source = Buffer.from('abcd');
  const handle = {
    async read(buffer, start, length) {
      assert.ok(length > 0);
      const bytesRead = source.copy(buffer, start, offset, offset + 1);
      offset += bytesRead;
      return { bytesRead };
    },
  };
  assert.deepEqual(await readSnapshot(handle, 4), source);
  offset = 0;
  await assert.rejects(readSnapshot(handle, 2), /output changed/);
  assert.equal(offset, 3);
});
