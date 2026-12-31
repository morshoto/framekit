import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compileWorker, firstLightII, recoveryTrial } from './client-loss.mjs';
import { pollReceiver } from './receiver-poll.mjs';
import { makeReceiverStore } from './receiver-store.mjs';

function fixture(t, route) {
  const dir = mkdtempSync(join(tmpdir(), 'spend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receiver.db');
  const ledger = join(dir, 'ledger.db');
  const job = firstLightII(route);
  const receiver = makeReceiverStore(path, 'permit', job, ledger);
  const snapshot = readFileSync(path);
  return { path, ledger, receiver, restore: () => writeFileSync(path, snapshot),
    poll: () => pollReceiver(path, job, 1) };
}

for (const route of ['cli', 'ax']) {
  test(route + ' revoked queued work stays rejected across receiver restore', t => {
    const { receiver, restore, poll } = fixture(t, route);
    receiver.revoke();
    restore();
    receiver.dispatch('permit');
    assert.equal(poll().writes, 0);
    assert.equal(poll().unrelated, 'original');
    assert.equal(receiver.observe().rejected, 1);
  });

  test(route + ' a failed project commit cannot return a spent permit', t => {
    const { path, receiver, restore, poll } = fixture(t, route);
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER fail BEFORE UPDATE ON project BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    } finally { db.close(); }
    assert.throws(() => receiver.dispatch('permit'), /interrupted/);
    restore();
    receiver.dispatch('permit');
    assert.equal(poll().writes, 0);
    assert.equal(receiver.observe().rejected, 1);
  });

  test(route + ' restoring the ledger too defeats single use', t => {
    const { receiver, ledger, restore, poll } = fixture(t, route);
    const original = readFileSync(ledger);
    receiver.dispatch('wrong');
    receiver.dispatch('permit', 'unrelated');
    receiver.dispatch('permit');
    assert.equal(poll().writes, 1);
    restore();
    assert.equal(poll().writes, 0);
    writeFileSync(ledger, original);
    receiver.dispatch('permit');
    assert.equal(poll().writes, 1);
  });
}

test('restoring all three mutable stores cannot replay against a surviving ledger', {
  skip: process.platform !== 'darwin' && 'requires macOS Swift and SQLite',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    for (const witnessed of [false, true]) {
      const row = await recoveryTrial(worker, route, 'rollback-both', 'service', undefined,
        { fenced: true, restoreReceiver: true, witnessed });
      assert.equal(row.sends, 2);
      assert.equal(row.beforeReconnect, 1);
      assert.equal(row.effects, witnessed ? 1 : 2);
      assert.equal(row.warnings.includes('late-effect'), !witnessed);
      assert.deepEqual(row.polls.map(p => p.writes), [0, 1, 0, witnessed ? 0 : 1]);
      assert.deepEqual(row.polls.map(p => p.revision), ['original', firstLightII(route).revision,
        'original', witnessed ? 'original' : firstLightII(route).revision]);
      assert.ok(row.polls.every(p => p.unrelated === 'original'));
      assert.equal(row.rejected, witnessed ? 1 : 0);
      assert.equal(row.handback, 'blocked');
      assert.equal(row.nativeEligible, false);
    }
  }
});
