import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { manifest } from '../../../scripts/research/public-surface/library.mjs';
import { pollReceiver } from '../same-account/receiver-poll.mjs';
import { makeReceiverStore } from '../same-account/receiver-store.mjs';
import { history } from './readback.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'receiver-poll-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'receiver.db');
  const job = { ...manifest, job: 'toy', attempt: 'first', route: 'cli' };
  const receiver = makeReceiverStore(path, 'permit', job);
  const expected = { ...manifest, revision: 'original', unrelated: 'original' };
  const binding = { route: 'synthetic-witness', operation: job.job, attempt: job.attempt, sample: 2 };
  return { path, receiver, poll: sample => pollReceiver(path, job, sample),
    read: rows => history(expected, expected, binding, rows) };
}

test('separate samples retain prior damage when restoring the receiver erases its log', t => {
  const { path, receiver, poll, read } = fixture(t);
  const initial = readFileSync(path);
  const first = poll(1);
  assert.deepEqual(readFileSync(path), initial);
  const outside = new DatabaseSync(path);
  try { outside.exec("UPDATE project SET revision = 'damage' WHERE name = 'unrelated'"); }
  finally { outside.close(); }
  const second = poll(2);
  writeFileSync(path, initial);
  const last = poll(3);
  assert.equal(receiver.observe().unrelatedIntact, true);
  const rows = [first, second, last];
  assert.deepEqual(rows.map(r => r.writes), [0, 1, 0]);
  assert.deepEqual(read(rows).map(r => r.fields.unrelated), ['match', 'mismatch', 'match']);
  assert.equal(read([first, { ...second, attempt: 'stale' }, last])[1].fields.unrelated, 'unknown');
});

test('missing projects lose only their own observation credit', t => {
  for (const target of [true, false]) {
    const { path, poll, read } = fixture(t);
    const outside = new DatabaseSync(path);
    try { outside.prepare('DELETE FROM project WHERE name = ?').run(target ? manifest.destination : 'unrelated'); }
    finally { outside.close(); }
    const { fields, terminal } = read([poll(2)])[1];
    assert.equal(fields.revision, target ? 'unknown' : 'match');
    assert.equal(fields.unrelated, target ? 'match' : 'unknown');
    assert.equal(terminal, false);
  }
});
