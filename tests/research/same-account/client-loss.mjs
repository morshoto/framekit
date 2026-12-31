import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { makeReceiver } from './receiver.mjs';
import { pollReceiver } from './receiver-poll.mjs';
import { makeReceiverStore } from './receiver-store.mjs';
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

export async function recoveryTrial(worker, route, fault, mode = 'service', change, { fenced = false, ...options } = {}) {
  return boundRecoveryTrial(worker, firstLightII(route), fault, mode, change, fenced, options);
}

export async function boundRecoveryTrial(worker, original, fault, mode = 'service', change, fenced = false,
  { restoreReceiver = false, witnessed = false } = {}) {
  const { route } = original;
  assert.ok(['cli', 'ax'].includes(route));
  assert.ok(fenced || (!restoreReceiver && !witnessed));
  const root = mkdtempSync(join(tmpdir(), 'reconnect-'));
  const durable = mode !== 'in-process';
  const key = value => digest(JSON.stringify(value));
  const approved = key(original);
  const requested = change ? key({ ...original, [change]: 'changed' }) : approved;
  const queue = join(root, 'provider.queue');
  const started = performance.now();
  const command = (op, id = requested) => execFileSync(worker, [mode, op, id, fault],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10000 }).trim();
  try {
    const receiverPath = join(root, 'receiver.db');
    const ledger = witnessed ? join(root, 'ledger.db') : undefined;
    const store = fenced ? makeReceiverStore(receiverPath, approved, original, ledger) : undefined;
    const receiverBackup = restoreReceiver ? readFileSync(receiverPath) : undefined;
    const polls = [];
    const poll = () => { if (store) polls.push(pollReceiver(receiverPath, original, polls.length + 1)); };
    poll();
    const receiver = store ?? makeReceiver(original.destination, original.revision);
    writeFileSync(queue, '');
    if (durable) assert.equal(command('approve', approved), 'approved');
    // Restore a valid pre-dispatch sender image after the worker exits.
    const journal = join(root, 'attempt.db');
    const provider = join(root, 'provider.db');
    const rollback = fault === 'rollback' || fault === 'rollback-both';
    const backup = rollback ? readFileSync(journal) : undefined;
    const providerBackup = fault === 'rollback-both' ? readFileSync(provider) : undefined;
    const replacedStore = fault === 'paused-sender' ? journal :
      ['paused-provider', 'swap-after-check'].includes(fault) ? provider : undefined;
    if (replacedStore) writeFileSync(replacedStore + '.approved', readFileSync(replacedStore));
    const barriers = [];
    const child = spawn(worker, [mode, 'run', requested, fault], { cwd: root, timeout: 15000 });
    const done = once(child, 'close');
    let claim;
    try {
      const [first] = await Promise.race([
        once(child.stdout, 'data'),
        done.then(([code, signal]) => { throw Error('Worker closed before claim: ' + (signal ?? code)); }),
      ]);
      claim = first.toString().trim();
      assert.equal(claim, change ? 'blocked' : 'claimed');
      // Replace one file while the original worker still holds both SQLite handles.
      if (replacedStore) {
        if (fault === 'swap-after-check') {
          child.stdin.write('continue\n');
          const [checked] = await Promise.race([
            once(child.stdout, 'data'),
            done.then(() => { throw Error('Worker closed before file check'); }),
          ]);
          assert.equal(checked.toString().trim(), 'checked');
          barriers.push('checked');
        }
        renameSync(replacedStore + '.approved', replacedStore);
        barriers.push(replacedStore === journal ? 'sender-replaced' : 'provider-replaced');
        if (store) {
          store.revoke();
          barriers.push('revoked');
        }
        assert.equal(command('inspect'), 'blocked');
        assert.equal(readFileSync(queue, 'utf8'), '');
      }
      if (fault === 'duplicate') assert.equal(command('run'), 'blocked');
      child.stdin.end(fault === 'disconnect' || change ? undefined : 'continue\n');
      const [code, signal] = await done;
      assert.equal(signal, null);
      assert.equal(code, mode !== 'service' && fault === 'disconnect' ? 71 :
        fault === 'before' ? 72 : fault === 'after' ? 73 : 0);
    } finally {
      // EOF would allow the service to continue. Stop only this trial's child.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    }

    // Try an unbound legacy save while the legitimate permit is still live.
    if (store && fault === 'legacy') {
      store.dispatch(null, 'unrelated');
      store.dispatch(key({ ...original, attempt: 'other' }));
      store.dispatch(approved, 'unrelated');
    }
    const events = () => readFileSync(queue, 'utf8').split('\n').filter(Boolean);
    let consumed = 0;
    const deliver = () => {
      for (const event of events().slice(consumed)) {
        consumed++;
        assert.equal(event, approved);
        if (store) store.dispatch(event);
        else receiver.apply(route === 'cli' ? 'create-library' : 'insert-selection', 'approved');
      }
    };
    if (fault !== 'delayed') deliver();
    const archived = [];
    const history = () => [...archived, ...receiver.observe().trace];
    const effects = () => history().filter(e => e.origin === 'approved').length;
    const beforeReconnect = effects();
    const queued = events().length;
    if (fault === 'corrupt') writeFileSync(join(root, 'attempt.db'), 'invalid');
    if (receiverBackup) {
      poll();
      archived.push(...receiver.observe().trace);
      writeFileSync(receiverPath, receiverBackup);
    }
    if (backup) writeFileSync(journal, backup);
    if (providerBackup) writeFileSync(provider, providerBackup);
    const lateRevocation = store && fault === 'delayed';
    if (lateRevocation) {
      store.revoke();
      store.dispatch(null, 'unrelated');
    }
    poll();
    const observation = command('inspect');
    const foreignObservation = command('inspect', key({ ...original, observer: 'another-client' }));
    const retry = durable ? command('run') : 'unavailable';
    deliver();
    if (!store && fault === 'legacy') {
      receiver.focusSave();
      receiver.apply('return', 'legacy');
    }
    poll();
    const stage = command('inspect');
    const { targetRevision, rejected } = receiver.observe();
    const evidence = history();
    const warnings = ['simulation-only'];
    if (receiverBackup) warnings.push('receiver-restored');
    if (evidence.some(event => event.origin !== 'approved')) warnings.push('external-writer');
    if (stage !== 'acknowledged') warnings.push('outcome-uncertain');
    if (events().length > 1) warnings.push('duplicate-send');
    if (beforeReconnect !== effects()) warnings.push('late-effect');
    return {
      route, mode, fault, job: original.job, attempt: original.attempt, build: original.build,
      target: original.destination, binding: approved, stage, observation, retry, beforeReconnect,
      sends: events().length, effects: effects(), unrelatedIntact: receiver.observe().unrelatedIntact &&
        archived.every(event => event.destination === original.destination),
      ...(store ? { polls } : {}), evidence, targetRevision, rejected, foreignObservation, warnings, interventions: 0,
      trace: ['approved', claim, ...barriers, ...Array(queued).fill('provider-queued'),
        ...(lateRevocation ? ['revoked'] : []), 'reconnect', observation,
        retry, ...events().slice(queued).map(() => 'provider-queued')],
      focusSensitiveActions: evidence.filter(e => e.kind === 'insert-selection').length,
      elapsedMs: Math.round(performance.now() - started),
      handback: 'blocked', nativeEligible: false, unknowns: ['receiver terminality', 'writer exclusion', 'timeline readback'],
    };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
