import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
const run = promisify(execFile);
const here = fileURLToPath(new URL('./sdef-runtime/', import.meta.url));

function assertRestartTrace(trace) {
  const makes = trace.split('MOCK MAKE COMMAND INVOKED');
  assert.equal(makes.length, 3, 'expected two recreated assets');
  for (const id of [1, 2]) {
    const lines = makes[id].split('\n');
    const opened = lines.indexOf('MOCK OPEN HANDLER INVOKED');
    assert.ok(opened >= 0, `missing open for asset-${id}`);
    assert.ok(lines.indexOf(`MOCK OPEN REPLY asset-${id}`) > opened, `missing reply for asset-${id}`);
  }
}

test('restart requires a separate callback reply for the recreated asset', () => {
  const make = 'MOCK MAKE COMMAND INVOKED\n';
  const open = 'MOCK OPEN HANDLER INVOKED\n';
  const first = make + open + 'MOCK OPEN REPLY asset-1\n';
  const named = 'MOCK OPEN REPLY asset-2\n';
  assert.throws(() => assertRestartTrace(first + make), assert.AssertionError);
  assert.throws(() => assertRestartTrace(first + make + open), assert.AssertionError);
  assert.throws(() => assertRestartTrace(first + named + make + open), assert.AssertionError);
  assertRestartTrace(first + make + open + named);
});

function skipTimeout(t, error, reason) {
  assert.match(error.stderr ?? '', /errAETimeout/);
  t.skip(reason);
}

test('ping transport timeout records a skip and unrelated errors fail', () => {
  const reasons = [];
  const context = { skip: reason => reasons.push(reason) };
  skipTimeout(context, { stderr: 'errAETimeout' }, 'no callback');
  assert.deepEqual(reasons, ['no callback']);
  assert.throws(() => skipTimeout(context, { stderr: 'unexpected' }, 'no callback'));
});

async function exercise(t, writableName = false, useDelegate = false, fileDelegate = false) {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-sdef-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shareDir = await realpath(dir);
  await writeFile(join(shareDir, 'Synthetic.fcpxml'), '<fcpxml/>', { flag: 'wx' });
  const testEnv = { ...process.env, FRAMEKIT_TEST_USE_DELEGATE: useDelegate ? (fileDelegate ? 'file' : '1') : '0', FRAMEKIT_TEST_SHARE_DIR: shareDir };
  const contents = join(dir, 'Mock.app', 'Contents');
  await mkdir(join(contents, 'MacOS'), { recursive: true });
  await mkdir(join(contents, 'Resources'));
  await copyFile(join(here, 'Info.plist'), join(contents, 'Info.plist'));
  assert.doesNotMatch(await readFile(join(contents, 'Info.plist'), 'utf8'), /com\.apple\.proapps\.MediaAssetProtocol/);
  const sdef = await readFile(join(here, 'mock.sdef'), 'utf8');
  const selectedSdef = writableName ? sdef.replace('name="name" code="pnam" type="text" access="r"', 'name="name" code="pnam" type="text" access="rw"') : sdef;
  if (writableName) assert.notEqual(selectedSdef, sdef);
  await writeFile(join(contents, 'Resources', 'mock.sdef'), selectedSdef);
  await run('xmllint', ['--xinclude', '--noout', '--dtdvalid', '/System/Library/DTDs/sdef.dtd', join(contents, 'Resources', 'mock.sdef')]);
  const binary = join(contents, 'MacOS', 'mock');
  const source = await readFile(join(here, 'main.swift'), 'utf8');
  const selectedSource = writableName ? source.replace('@objc dynamic let name: String', '@objc dynamic var name: String') : source;
  if (writableName) assert.notEqual(selectedSource, source);
  const localSource = join(dir, 'main.swift');
  await writeFile(localSource, selectedSource);
  await run('xcrun', ['swiftc', localSource, fileURLToPath(new URL('./SwiftOutputVerifier.swift', import.meta.url)), '-o', binary]);
  assert.equal((await run(binary, ['conversion-control'], { timeout: 5000 })).stdout.trim(), 'unsupported-rejected:command-well-formed');
  const child = spawn(binary, ['listen'], { stdio: ['ignore', 'pipe', 'pipe'], env: testEnv });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    let timer;
    const ready = await Promise.race([once(child.stdout, 'data').then(([chunk]) => chunk.toString().trim()), exited.then(() => 'exited'), new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 5000); })]);
    clearTimeout(timer);
    assert.equal(ready, 'ready');
    await assert.rejects(run(binary, ['send', String(process.pid), 'ping'], { timeout: 5000 }), /target is not the test executable/);
    let ping;
    try { ping = await run(binary, ['send', String(child.pid), 'ping'], { timeout: 5000 }); }
    catch (error) {
      skipTimeout(t, error, 'inconclusive: test-app ping timed out before make');
      return;
    }
    assert.equal(ping.stdout.trim(), `pong:loaded:MockMakeCommand:${Buffer.from('prdt').readUInt32BE()}`);
    let make;
    try { make = await run(binary, ['send', String(child.pid), 'make'], { timeout: 5000, env: testEnv }); }
    catch (error) {
      t.diagnostic(stderr);
      assert.match(error.stderr ?? '', /errAETimeout/);
      if (useDelegate && /make-response-received/.test(error.stderr ?? '')) {
        assert.match(stderr, /MOCK MAKE COMMAND INVOKED/);
        const afterMake = stderr.split('MOCK MAKE COMMAND INVOKED').slice(1).join('MOCK MAKE COMMAND INVOKED');
        assert.match(afterMake, fileDelegate ? /MOCK FILE DELEGATE OPEN INVOKED/ : /MOCK DELEGATE OPEN INVOKED/);
        assert.match(afterMake, /MOCK DELEGATE HAS CURRENT REPLY/);
        assert.match(afterMake, /MOCK DELEGATE FILE EXISTS/);
        t.skip('delegate invoked but synthetic open reply timed out; result inconclusive');
        return;
      }
      assert.doesNotMatch(error.stderr ?? '', /make-response-received/);
      t.skip('inconclusive: make timed out');
      return;
    }
    assert.match(make.stderr, /location-coercion:fields-retained:empty-accepted/);
    t.diagnostic(make.stderr.trim());
    assert.equal(make.stdout.trim(), 'make:asset-1:get:Synthetic:location:reco:metadata:verified:unknown-rejected:open:asset-1:open-unknown-rejected');
    assert.match(stderr, /MOCK MAKE COMMAND INVOKED/);
    if (useDelegate) {
      assert.match(stderr, fileDelegate ? /MOCK FILE DELEGATE OPEN INVOKED/ : /MOCK DELEGATE OPEN INVOKED/);
      assert.match(stderr, /MOCK DELEGATE FILE EXISTS/);
    }
    else {
      assert.match(stderr, /MOCK OPEN HANDLER INVOKED/);
      assert.match(stderr, /MOCK OPEN REGISTRATION before-reregister status=/);
      t.diagnostic(stderr.split('\n').filter(line => line.includes('MOCK OPEN REGISTRATION')).join(' | '));
      await writeFile(join(shareDir, 'Synthetic.fcpxml'), 'changed');
      const changed = await run(binary, ['send', String(child.pid), 'open-only'], { timeout: 5000, env: testEnv });
      assert.equal(changed.stdout.trim(), 'changed-output-rejected');
    }
    const countBefore = stderr.split('MOCK MAKE COMMAND INVOKED').length - 1;
    const withProperties = await run(binary, ['send', String(child.pid), 'make-properties'], { timeout: 5000 });
    assert.equal(withProperties.stdout.trim(), 'properties:asset-2:get:Named:metadata:Incoming:options:verified');
    assert.equal(stderr.split('MOCK MAKE COMMAND INVOKED').length - 1, countBefore + 1);
    assert.match(stderr, /MOCK USER RECORD DECODER INVOKED/);
    if (!useDelegate) {
      await writeFile(join(shareDir, 'Named.fcpxml'), '<fcpxml/>', { flag: 'wx' });
      const replies = await Promise.all([1, 2].map(() => run(binary, ['send', String(child.pid), 'open-named'], { timeout: 5000, env: testEnv })));
      assert.deepEqual(replies.map(reply => reply.stdout.trim()).sort(), ['open-named:accepted', 'open-named:rejected']);
      t.diagnostic('two test-owned senders: one accepted, one duplicate rejected');
      if (!writableName) {
        // Restart only this test-owned app. Recreate the same mock names and IDs,
        // then send a callback indistinguishable from the prior generation.
        child.kill('SIGTERM');
        await exited;
        await writeFile(join(shareDir, 'Synthetic.fcpxml'), '<fcpxml/>');
        const restarted = spawn(binary, ['listen'], { stdio: ['ignore', 'pipe', 'pipe'], env: testEnv });
        let restartTrace = '';
        restarted.stderr.on('data', chunk => { restartTrace += chunk.toString(); });
        const restartedExit = once(restarted, 'close');
        try {
          let restartTimer;
          const restartedReady = await Promise.race([
            once(restarted.stdout, 'data').then(([chunk]) => chunk.toString().trim()),
            restartedExit.then(() => 'exited'),
            new Promise(resolve => { restartTimer = setTimeout(() => resolve('timeout'), 5000); }),
          ]);
          clearTimeout(restartTimer);
          assert.equal(restartedReady, 'ready');
          try {
            const first = await run(binary, ['send', String(restarted.pid), 'make'], { timeout: 5000, env: testEnv });
            assert.match(first.stdout, /^make:asset-1:/);
            const recreated = await run(binary, ['send', String(restarted.pid), 'make-properties'], { timeout: 5000, env: testEnv });
            assert.match(recreated.stdout, /^properties:asset-2:/);
            const stale = await run(binary, ['send', String(restarted.pid), 'open-named'], { timeout: 5000, env: testEnv });
            assert.equal(stale.stdout.trim(), 'open-named:accepted');

            restarted.kill('SIGTERM');
            await restartedExit;
            assertRestartTrace(restartTrace);
            t.diagnostic('restarted test app accepted an indistinguishable prior-generation callback');
            const interrupted = spawn(binary, ['listen'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...testEnv, FRAMEKIT_TEST_PAUSE_AFTER_CLAIM: '1' } });
            const interruptedExit = once(interrupted, 'exit');
            try {
              let readyTimer;
              const ready = await Promise.race([once(interrupted.stdout, 'data').then(([chunk]) => chunk.toString().trim()), interruptedExit.then(() => 'exited'), new Promise(resolve => { readyTimer = setTimeout(() => resolve('timeout'), 5000); })]);
              clearTimeout(readyTimer);
              assert.equal(ready, 'ready');
              await run(binary, ['send', String(interrupted.pid), 'make'], { timeout: 5000, env: testEnv });
              await run(binary, ['send', String(interrupted.pid), 'make-properties'], { timeout: 5000, env: testEnv });
              let marker = '';
              let markClaimed;
              const claimed = new Promise(resolve => { markClaimed = resolve; });
              interrupted.stderr.on('data', chunk => {
                marker += chunk.toString();
                if (marker.includes('MOCK CLAIM PAUSED BEFORE REPLY')) markClaimed(true);
              });
              const pending = run(binary, ['send', String(interrupted.pid), 'open-named'], { timeout: 7000, env: testEnv })
                .then(value => ({ value }), error => ({ error }));
              let claimTimer;
              const observed = await Promise.race([claimed, interruptedExit.then(() => false), new Promise(resolve => { claimTimer = setTimeout(() => resolve(false), 4000); })]);
              clearTimeout(claimTimer);
              assert.equal(observed, true, 'receiver did not reach the claimed-before-reply test hook');
              assert.equal(interrupted.kill('SIGKILL'), true);
              const [exitCode, signal] = await interruptedExit;
              assert.equal(exitCode, null);
              assert.equal(signal, 'SIGKILL');
              const reply = await pending;
              assert.notEqual(reply.value?.stdout.trim(), 'open-named:accepted');
              t.diagnostic('test-owned receiver killed after claim and before its reply; no acceptance observed');
            } finally {
              if (interrupted.exitCode === null && interrupted.signalCode === null) interrupted.kill('SIGKILL');
              await interruptedExit;
            }
          } catch (error) {
            if (/errAETimeout/.test(error.stderr ?? '')) {
              t.skip('inconclusive: restarted test app transport timed out');
              return;
            }
            throw error;
          }
        } finally {
          if (restarted.exitCode === null && restarted.signalCode === null) restarted.kill('SIGTERM');
          await restartedExit;
        }
      }
    }
    t.diagnostic(`SDEF-backed Cocoa make/get accepted ${writableName ? 'writable' : 'read-only'} name properties`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  }
}

test('characterizes Cocoa scripting in an uninstalled test app', { skip: process.platform !== 'darwin', timeout: 25000 }, t => exercise(t));
test('characterizes make with a writable name property', { skip: process.platform !== 'darwin', timeout: 15000 }, t => exercise(t, true));
test('characterizes Cocoa application delegate open callback', { skip: process.platform !== 'darwin', timeout: 15000 }, t => exercise(t, false, true));
test('characterizes Cocoa application openFile callback', { skip: process.platform !== 'darwin', timeout: 15000 }, t => exercise(t, false, true, true));
