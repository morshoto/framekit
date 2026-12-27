import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startReceiver, startSender } from './harness.mjs';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'generation-fence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const generation = join(dir, 'generation');
  const output = join(dir, 'output');
  await writeFile(generation, '1');
  return { generation, output };
}

test('receiver-enforced stale generation rejects delayed operation', async t => {
  const paths = await setup(t);
  const child = await startReceiver({ ...paths, generationId: '1', mode: 'receiver-check' });
  await writeFile(paths.generation, '2');
  assert.equal(await child.execute(), 'rejected-stale');
  await assert.rejects(readFile(paths.output), { code: 'ENOENT' });
});

test('legacy and preaccepted delayed work bypass sender generation', async t => {
  const paths = await setup(t);
  for (const mode of ['legacy', 'check-before-queue']) {
    await writeFile(paths.generation, '1');
    const child = await startReceiver({ ...paths, generationId: '1', mode });
    await writeFile(paths.generation, '2');
    assert.equal(await child.execute(), 'executed');
  }
  assert.equal(await readFile(paths.output, 'utf8'), 'legacy\ncheck-before-queue\n');
});

test('missing or malformed generation fails closed at receiver', async t => {
  const paths = await setup(t);
  for (const generation of ['', 'partial']) {
    const child = await startReceiver({ ...paths, generationId: '1', mode: 'receiver-check' });
    await writeFile(paths.generation, generation);
    assert.equal(await child.execute(), 'rejected-stale');
  }
  const child = await startReceiver({ ...paths, generationId: '1', mode: 'receiver-check' });
  await unlink(paths.generation);
  assert.equal(await child.execute(), 'rejected-stale');
  await assert.rejects(readFile(paths.output), { code: 'ENOENT' });
});

test('generation change after receiver check can still race the write', async t => {
  const paths = await setup(t);
  const child = await startReceiver({ ...paths, generationId: '1', mode: 'check-then-pause' });
  if (typeof child.begin !== 'function') {
    await child.execute();
    assert.fail('receiver has no deterministic check/write barrier');
  }
  assert.equal(await child.begin(), 'checked');
  await writeFile(paths.generation, '2');
  assert.equal(await child.finish(), 'executed');
  assert.equal(await readFile(paths.output, 'utf8'), 'check-then-pause\n');
});


test('killing a sender cannot retract work already handed to another process', async t => {
  const paths = await setup(t);
  const trigger = `${paths.output}.trigger`;
  const before = await startSender({ ...paths, trigger });
  await before.kill();
  await assert.rejects(readFile(paths.output), { code: 'ENOENT' });
  const after = await startSender({ ...paths, trigger });
  await after.dispatch();
  await after.kill();
  await writeFile(trigger, 'continue');
  let actual;
  for (let i = 0; i < 100; i++) {
    try { actual = await readFile(paths.output, 'utf8'); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(actual, 'delayed receiver executed\n');
});

test('synthetic receiver checks target separately from matching generation', async t => {
  const paths = await setup(t);
  const sentinel = `${paths.output}.unrelated`;
  await writeFile(sentinel, 'untouched');
  const wrong = await startReceiver({ ...paths, generationId: '1', mode: 'target-check', target: 'project-b', allowedTarget: 'project-a' });
  assert.equal(await wrong.execute(), 'rejected-target');
  await assert.rejects(readFile(paths.output), { code: 'ENOENT' });
  const right = await startReceiver({ ...paths, generationId: '1', mode: 'target-check', target: 'project-a', allowedTarget: 'project-a' });
  assert.equal(await right.execute(), 'executed');
  assert.equal(await readFile(paths.output, 'utf8'), 'target-check\n');
  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  const missing = await startReceiver({ ...paths, generationId: '1', mode: 'target-check', allowedTarget: 'project-a' });
  assert.equal(await missing.execute(), 'rejected-target');
  await writeFile(paths.generation, '2');
  const stale = await startReceiver({ ...paths, generationId: '1', mode: 'target-check', target: 'project-a', allowedTarget: 'project-a' });
  assert.equal(await stale.execute(), 'rejected-stale');
  assert.equal(await readFile(paths.output, 'utf8'), 'target-check\n');
});

test('matching generation and target alone permit duplicate client execution', async t => {
  const paths = await setup(t);
  const request = { ...paths, generationId: '1', mode: 'target-check', target: 'project-a', allowedTarget: 'project-a' };
  const [first, second] = await Promise.all([startReceiver(request), startReceiver(request)]);
  const results = await Promise.all([first.execute(), second.execute()]);
  assert.deepEqual(results, ['executed', 'executed']);
  assert.equal(await readFile(paths.output, 'utf8'), 'target-check\ntarget-check\n');
});

test('matching invalid generations cannot authorize a queued write', async t => {
  const paths = await setup(t);
  for (const generationId of ['partial', '', '0', '01', '1\n', '9007199254740992']) {
    await writeFile(paths.generation, generationId);
    const child = await startReceiver({ ...paths, generationId, mode: 'receiver-check' });
    assert.equal(await child.execute(), 'rejected-stale');
    await assert.rejects(readFile(paths.output), { code: 'ENOENT' });
  }
});
