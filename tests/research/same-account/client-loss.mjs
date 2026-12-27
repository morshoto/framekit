import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { makeReceiver } from './receiver.mjs';
import { scope } from './decision.mjs';

export function firstLightII(route) {
  assert.ok(['cli', 'ax'].includes(route));
  let offset = 0;
  const clips = [72, 80, 64, 96, 72, 80, 72, 64, 80].map((duration, i) => {
    const start = i * 12;
    const clip = { digest: digest('synthetic-source-' + (i % 8)), in: start, out: start + duration, offset };
    offset += duration;
    return clip;
  });
  const timeline = { width: 1920, height: 1080, fps: 24, audio: false, clips };
  return {
    route, job: 'fixture-II', attempt: 'attempt-1', approval: 'approval-1',
    build: 'fake-' + route + '-1', epoch: scope.epoch, observer: 'fixture-owner',
    destination: 'fixture/Review.fcpbundle/Morning Ritual/First Light II',
    revision: digest(JSON.stringify(timeline)), timeline,
    search: scope.searchV2Fingerprint, publish: scope.publishV3Fingerprint,
  };
}

export function compileWorker(t) {
  const dir = mkdtempSync(join(tmpdir(), 'client-loss-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'worker');
  execFileSync('swiftc', [fileURLToPath(new URL('ClientLoss.swift', import.meta.url)), '-o', output]);
  return output;
}

export async function recoveryTrial(worker, route, fault, mode = 'service', change) {
  const root = mkdtempSync(join(tmpdir(), 'reconnect-'));
  const original = firstLightII(route);
  const key = value => digest(JSON.stringify(value));
  const approved = key(original);
  const requested = change ? key({ ...original, [change]: 'changed' }) : approved;
  const queue = join(root, 'provider.queue');
  const started = performance.now();
  const command = (op, id = requested) => execFileSync(worker, [mode, op, id, fault],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10000 }).trim();
  try {
    writeFileSync(queue, '');
    if (mode === 'service') assert.equal(command('approve', approved), 'approved');
    const child = spawn(worker, [mode, 'run', requested, fault], { cwd: root, timeout: 15000 });
    const done = once(child, 'close');
    const [first] = await once(child.stdout, 'data');
    const claim = first.toString().trim();
    assert.equal(claim, change ? 'blocked' : 'claimed');
    if (fault === 'duplicate') assert.equal(command('run'), 'blocked');
    child.stdin.end(fault === 'disconnect' || change ? undefined : 'continue\n');
    const [code, signal] = await done;
    assert.equal(signal, null);
    assert.equal(code, mode === 'in-process' && fault === 'disconnect' ? 71 :
      fault === 'before' ? 72 : fault === 'after' ? 73 : 0);

    const receiver = makeReceiver(original.destination, original.revision);
    const events = () => readFileSync(queue, 'utf8').split('\n').filter(Boolean);
    const deliver = () => {
      for (const event of events()) {
        assert.equal(event, approved);
        receiver.apply(route === 'cli' ? 'create-library' : 'insert-selection', 'approved');
      }
    };
    if (fault !== 'delayed') deliver();
    const effects = () => receiver.observe().trace.filter(e => e.origin === 'approved').length;
    const beforeReconnect = effects();
    if (fault === 'corrupt') writeFileSync(join(root, 'attempt.db'), 'invalid');
    const observation = command('inspect');
    const retry = mode === 'service' ? command('run') : 'unavailable';
    if (fault === 'delayed') deliver();
    if (fault === 'legacy') {
      receiver.focusSave();
      receiver.apply('return', 'legacy');
    }
    const stage = command('inspect');
    return {
      route, mode, fault, job: original.job, attempt: original.attempt, build: original.build,
      target: original.destination, binding: approved, stage, observation, retry, beforeReconnect,
      sends: events().length, effects: effects(), unrelatedIntact: receiver.observe().unrelatedIntact,
      evidence: receiver.observe().trace, elapsedMs: Math.round(performance.now() - started),
      handback: 'blocked', nativeEligible: false, unknowns: ['receiver terminality', 'writer exclusion', 'timeline readback'],
    };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
