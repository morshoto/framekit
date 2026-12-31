import { offlineJob } from '../../../adapters/final-cut/typescript/src/offline-delivery.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark } from '../../research/same-account/benchmark.mjs';

const success = ['verified', 1, 1, 1, 'none'];
const blocked = ['local-only', 0, 0, 0, 'retrieve'];
const rejected = ['rejected-before-dispatch', 0, 0, 0, 'inspect'];
const scenarios = {
  eligible: success, request: ['request-mismatch', 0, 0, 0, 'inspect'], 'no-consent': blocked, search: blocked, publish: blocked, both: blocked,
  missing: blocked, stale: rejected, xml: rejected, destination: rejected, media: rejected,
  concurrent: success, before: ['preflight', 0, 0, 0, 'inspect'],
  after: ['dispatch-claimed', 1, 0, 0, 'inspect'],
  lost: ['possibly-dispatched', 1, 1, 0, 'inspect'],
  interrupted: ['verification-pending', 1, 1, 1, 'confirm-verification'],
  overwrite: success, expired: blocked, interference: success,
  restart: ['possibly-dispatched', 1, 1, 0, 'inspect'], build: blocked, local: blocked,
  readback: ['verification-pending', 1, 1, 1, 'confirm-verification'],
};

for (const [scenario, expected] of Object.entries(scenarios)) {
  test('offline First Light / ' + scenario, async t => {
    const { diagnostics, ...row } = await benchmark(scenario);
    t.diagnostic(JSON.stringify({ scenario, expected, ...row }));
    assert.deepEqual([row.state, row.claims, row.opens, row.verifications, row.next], expected);
    assert.ok(row.historyIntact && row.unrelatedIntact);
    assert.equal(diagnostics.records.length, ['search', 'publish'].includes(scenario) ? 1 : 2);
    assert.ok(diagnostics.records.every(record => record.reservation === 'retain'));
    assert.equal(diagnostics.newOperation.status, 'blocked');
    assert.ok(diagnostics.blockedActions.includes('dispatch'));
    assert.doesNotMatch(JSON.stringify(diagnostics), /file:|fixture-job|private-query|private-token/);
    if (scenario === 'missing') assert.ok(!diagnostics.newOperation.reasons.includes('build-mismatch'));
    if (scenario === 'request') assert.ok(!diagnostics.availableActions.includes('retrieve'));
    if (scenario === 'no-consent') assert.equal(row.reason, 'approval-mismatch');
    if (scenario === 'both') assert.ok(diagnostics.newOperation.reasons.includes('continuous-enforcement'));
    if (scenario === 'build') assert.ok(diagnostics.newOperation.reasons.includes('build-mismatch'));
    if (scenario === 'expired') assert.ok(diagnostics.newOperation.reasons.includes('decision-expired'));
    if (['eligible', 'restart'].includes(scenario)) {
      assert.deepEqual(row.statusTrace, ['status', 'history']);
      assert.equal(row.savedStateIntact, true);
    }
    if (scenario === 'interference') assert.deepEqual(row.escaped, ['save', 'open', 'browser']);
  });
}
test('unknown scenarios cannot simulate', () => assert.rejects(benchmark('unknown'), /UNKNOWN_SCENARIO/));

import { fork, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, fakeReceiver } from '../../research/same-account/benchmark.mjs';

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'search'), JSON.stringify({ version: 2, query: 'private-query' }));
  writeFileSync(join(root, 'publish'), JSON.stringify({ version: 3, token: 'private-token' }));
  return root;
}
function noDispatch(root, receiver) {
  assert.equal(receiver.observe().opens, 0);
  assert.ok(!readdirSync(root).some(name => readFileSync(join(root, name),'utf8').includes('dispatch-claimed')));
}
for (const change of [{ mcpBuild: 'fixture', extensionBuild: 'mcp-extension' },
  { editorBuild: undefined }, { extensionBuild: ['extension'] }]) {
  test('reject changed or malformed builds ' + JSON.stringify(change), async t => {
    const root = store(t);
    const receiver = fakeReceiver(root);
    const c = start(root, receiver, 'eligible', e => Object.assign(e.builds, change));
    if (c.delivery) await c.delivery.execute(c.binding, c.attemptId);
    noDispatch(root, receiver);
    assert.ok(c.diagnostics.newOperation.reasons.includes('build-mismatch'));
  });
}
for (const mode of ['local','no-consent']) {
  test('approve after ' + mode, async t => {
    const root = store(t);
    const receiver = fakeReceiver(root);
    start(root, receiver, mode);
    const c = start(root, receiver);
    assert.equal((await c.delivery.execute(c.binding, c.attemptId)).phase, 'acknowledged');
    assert.equal(receiver.observe().opens, 1);
  });
}

for (const fault of ['xml','corrupt','media','parent','occupied','symlink','approval','manifest']) {
  test('resume rejects ' + fault + ' without replacement', t => {
    const root = store(t);
    const receiver = fakeReceiver(root);
    start(root, receiver, 'local');
    const stage = offlineJob(root, 'fixture-job').path('review.fcpxml');
    if (fault === 'xml') writeFileSync(stage, readFileSync(stage, 'utf8').replaceAll('First Light','Second'));
    if (fault === 'corrupt') writeFileSync(stage, Buffer.from([255]));
    if (fault === 'symlink') {
      const copy = join(root,'copy');
      writeFileSync(copy, readFileSync(stage));
      rmSync(stage);
      symlinkSync(copy, stage);
    }
    if (fault === 'approval') writeFileSync(offlineJob(root, 'fixture-job').path('approval'), JSON.stringify({ binding: { jobId: 'other' } }));
    if (fault === 'manifest') writeFileSync(offlineJob(root, 'fixture-job').path('preparation'), 'other');
    const before = () => readdirSync(root).sort().map(name => [name, readFileSync(join(root,name))]);
    const saved = before();
    assert.throws(() => start(root, receiver, 'eligible', (_, snapshot) => {
      if (fault === 'media') snapshot.media[0].identity = 'different';
      if (fault === 'parent') snapshot.parentIdentity = 'replaced';
      if (fault === 'occupied') snapshot.destinationState = 'occupied';
    }));
    assert.deepEqual(before(), saved);
    noDispatch(root, receiver);
  });
}

test('restart after preparation and concurrent identical approval', async t => {
  const root = store(t);
  start(root, fakeReceiver(root), 'no-consent');
  const expires = String(Date.now() + 60000);
  const run = () => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('../../research/same-account/benchmark.mjs', import.meta.url)),
      [root, 'approve', expires], { execArgv: ['--import','tsx'] });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error('exit ' + code)));
  });
  await Promise.all([run(), run(), run()]);
  assert.equal(start(root, fakeReceiver(root)).attempt.phase, 'approved');
  noDispatch(root, fakeReceiver(root));
});

for (const record of ['approval', 'preparation']) {
  test('recheck ' + record + ' before claim', async t => {
    const root = store(t);
    const receiver = fakeReceiver(root);
    const c = start(root, receiver);
    writeFileSync(offlineJob(root, 'fixture-job').path(record), '{}');
    assert.equal((await c.delivery.execute(c.binding, c.attemptId)).phase, 'rejected-before-dispatch');
    noDispatch(root, receiver);
  });
}

test('reject a redirected store before preparing', t => {
  const root = store(t);
  const link = join(root, 'redirect');
  symlinkSync(root, link);
  assert.throws(() => start(link, fakeReceiver(root)), /STORE_INVALID/);
  assert.deepEqual(readdirSync(root).sort(), ['publish','redirect','search']);
});

test('fresh passive status after acknowledgment never acquires verification authority', async t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  const c = start(root, receiver);
  await c.delivery.execute(c.binding, c.attemptId);
  const saved = start(root, receiver);
  assert.equal(saved.attempt.phase, 'acknowledged');
  assert.equal(saved.attempt.nextAction, 'inspect');
  assert.equal(saved.delivery, undefined);
  assert.equal(saved.capabilities.nativeDelivery, 'blocked');
  assert.equal(receiver.observe().opens, 1);
});

import { aliasScope, secondScope } from '../../research/same-account/decision.mjs';

for (const lost of [true, false]) {
  test('one delivery across job aliases, explicit second destination, lost=' + lost, async t => {
    const root = store(t);
    const expiresAt = Date.now() + 60000;
    const run = async (scope, operation, fault) => {
      const receiver = fakeReceiver(root, fault, scope);
      const c = start(root, receiver, fault, (e, snapshot) => {
        e.consent.expiresAt = expiresAt;
        if (!scope) return;
        snapshot.destinationUrl = scope.destination;
        e.evidence.scope = scope;
        e.consent = { ...e.consent, scope, operation };
        return { job: scope.job, destination: scope.destination, operation };
      });
      const result = await c.delivery.execute(c.binding, c.attemptId);
      assert.ok(receiver.observe().unrelatedIntact);
      return [result.phase, receiver.observe().opens];
    };
    assert.deepEqual(await run(undefined, undefined, lost ? 'lost' : 'eligible'),
      [lost ? 'possibly-dispatched' : 'acknowledged', 1]);
    assert.deepEqual(await run(aliasScope, 'fixture-operation'), ['rejected-before-dispatch', 0]);
    assert.deepEqual(await run(secondScope, 'explicit-new-copy'), ['acknowledged', 1]);
    assert.equal(readdirSync(root).filter(name => name.endsWith('.4') &&
      JSON.parse(readFileSync(join(root,name))).phase === 'dispatch-claimed').length, 2);
  });
}

test('fresh client completes the approved simulation and a second client only retrieves it', async t => {
  const root = store(t);
  const run = () => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('../../research/same-account/benchmark.mjs', import.meta.url)),
      [root, 'complete'], { execArgv: ['--import','tsx'] });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error('exit ' + code)));
  });
  await run();
  const c = start(root, fakeReceiver(root));
  assert.equal(c.attempt.phase, 'verified');
  assert.equal(c.attempt.nextAction, 'none');
  assert.equal(readFileSync(join(root,'checks'),'utf8'), '1');
  assert.deepEqual(c.trace, ['status','history']);
});

test('concurrent verification has no dispatch port', async t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  const c = start(root, receiver);
  await c.delivery.execute(c.binding, c.attemptId);
  const results = await Promise.all([c.verify(c.binding,c.attemptId), c.verify(c.binding,c.attemptId)]);
  assert.ok(results.every(r => r.phase === 'verified'));
  assert.equal(receiver.observe().opens, 1);
  assert.equal(readFileSync(join(root,'checks'),'utf8'), '11');
});

for (const fault of ['unsupported-history','lost-isolation','build-replaced']) {
  test(fault + ' blocks delivery', async t => {
    const root = store(t);
    const receiver = fakeReceiver(root);
    if (fault === 'unsupported-history') writeFileSync(join(root,'search'), '{"version":99}');
    let env;
    const c = start(root, receiver, fault, e => { env = e; });
    if (fault === 'lost-isolation') env.evidence = undefined;
    if (fault === 'build-replaced') env.builds = {};
    if (c.delivery) assert.equal((await c.delivery.execute(c.binding, c.attemptId)).phase, 'rejected-before-dispatch');
    else assert.equal(c.diagnostics.newOperation.status, 'blocked');
    noDispatch(root, receiver);
  });
}

test('incomplete approval history cannot recreate a sender after restart', t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  const c = start(root, receiver);
  const approval = offlineJob(root, 'fixture-job').path('approval');
  rmSync(approval);
  const before = readdirSync(root).sort();
  const saved = start(root, receiver, 'eligible', e => {
    e.consent.expiresAt = c.binding.expiresAt;
    e.observe = () => assert.fail('unexpected capability probe');
  });
  assert.equal(saved.reason, 'incomplete-history');
  assert.equal(saved.delivery, undefined);
  assert.deepEqual(readdirSync(root).sort(), before);
  noDispatch(root, receiver);
});

test('staged bytes must remain approved during asynchronous preflight', async t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  const c = start(root, receiver);
  const pending = c.delivery.execute(c.binding, c.attemptId);
  writeFileSync(offlineJob(root, 'fixture-job').path('review.fcpxml'), 'replaced');
  assert.equal((await pending).phase, 'rejected-before-dispatch');
  noDispatch(root, receiver);
});

test('redirected root with trailing separators never stages bytes', t => {
  const root = store(t);
  const link = join(root, 'redirect');
  symlinkSync(root, link);
  assert.throws(() => start(link + '//', fakeReceiver(root)), /STORE_INVALID/);
  assert.deepEqual(readdirSync(root).sort(), ['publish','redirect','search']);
});

test('status process reports intact prepared checkpoint without approval', t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  start(root, receiver);
  rmSync(offlineJob(root, 'fixture-job').path('approval'));
  rmSync(readdirSync(root).filter(name => name.endsWith('.2')).map(name => join(root, name))[0]);
  const result = spawnSync(process.execPath, ['--import','tsx',
    fileURLToPath(new URL('../../research/same-account/benchmark.mjs', import.meta.url)), root, 'status'],
    { input: JSON.stringify({ job: 'fixture-job' }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(result.stdout);
  assert.equal(saved.phase, 'prepared');
  assert.equal(saved.reason, 'incomplete-history');
  assert.equal(saved.next, 'inspect');
  noDispatch(root, receiver);
});

test('malformed retained history cannot hide saved status', t => {
  const root = store(t);
  const receiver = fakeReceiver(root);
  start(root, receiver);
  rmSync(join(root, 'search'));
  symlinkSync(root, join(root, 'search'));
  const saved = start(root, receiver);
  assert.equal(saved.attempt.phase, 'approved');
  assert.equal(saved.reason, 'history-unavailable');
  assert.equal(saved.diagnostics.newOperation.status, 'blocked');
});

import { compileWorker, firstLightII, recoveryTrial } from '../../research/same-account/client-loss.mjs';

test('First Light II recovery scope binds ordered source ranges and repeated media', () => {
  const { timeline } = firstLightII('cli');
  assert.deepEqual([timeline.width, timeline.height, timeline.fps, timeline.audio], [1920, 1080, 24, false]);
  assert.equal(timeline.clips.length, 9);
  assert.equal(new Set(timeline.clips.map(c => c.digest)).size, 8);
  assert.equal(timeline.clips.reduce((offset, clip) => {
    assert.equal(clip.offset, offset);
    assert.ok(clip.in >= 0 && clip.out > clip.in);
    return offset + clip.out - clip.in;
  }, 0), 680);
});

test('same-account Swift worker survives client loss without granting recovery', {
  skip: process.platform !== 'darwin' && 'requires the macOS Swift and SQLite toolchain',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    for (const [fault, stage, sends, observed] of [
      ['disconnect', 'acknowledged', 1, 1], ['before', 'claimed', 0, 0],
      ['after', 'claimed', 1, 1], ['lost', 'claimed', 1, 1],
      ['duplicate', 'acknowledged', 1, 1], ['delayed', 'claimed', 1, 1],
      ['legacy', 'acknowledged', 1, 1], ['restart', 'acknowledged', 1, 1],
    ]) {
      const row = await recoveryTrial(worker, route, fault);
      t.diagnostic(JSON.stringify(row));
      assert.deepEqual([row.stage, row.sends, row.effects], [stage, sends, observed]);
      assert.equal(row.beforeReconnect, fault === 'delayed' ? 0 : observed);
      assert.equal(row.unrelatedIntact, fault !== 'legacy');
      assert.equal(row.observation, stage);
      assert.equal(row.retry, 'blocked');
      assert.equal(row.foreignObservation, 'blocked');
      assert.equal(row.focusSensitiveActions, route === 'ax' ? observed : 0);
      assert.equal(row.warnings.includes('external-writer'), fault === 'legacy');
      assert.deepEqual(row.trace.slice(0, 2), ['approved', 'claimed']);
      assert.equal(row.nativeEligible, false);
      assert.equal(row.handback, 'blocked');
    }
    const client = await recoveryTrial(worker, route, 'disconnect', 'in-process');
    assert.deepEqual([client.sends, client.observation], [0, 'unknown']);
    const journaled = await recoveryTrial(worker, route, 'disconnect', 'journaled-client');
    t.diagnostic(JSON.stringify({ client, journaled }));
    assert.deepEqual([journaled.sends, journaled.observation, journaled.retry], [0, 'claimed', 'blocked']);
    for (const key of Object.keys(firstLightII(route))) {
      const changed = await recoveryTrial(worker, route, 'mismatch', 'service', key);
      assert.deepEqual([changed.stage, changed.sends, changed.observation], ['blocked', 0, 'blocked'], key);
    }
    const corrupt = await recoveryTrial(worker, route, 'corrupt');
    assert.deepEqual([corrupt.observation, corrupt.retry, corrupt.sends], ['blocked', 'blocked', 1]);
  }
});

test('a worker exiting before the claim rejects the trial', { timeout: 5000 }, async () => {
  await assert.rejects(recoveryTrial(process.execPath, 'cli', 'disconnect', 'in-process'),
    /Worker closed before claim/);
});

test('restoring an approved sender journal cannot replay a queued effect', {
  skip: process.platform !== 'darwin' && 'requires the macOS Swift and SQLite toolchain',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    for (const fault of ['paused-sender', 'paused-provider']) {
      const paused = await recoveryTrial(worker, route, fault);
      t.diagnostic(JSON.stringify(paused));
      assert.deepEqual([paused.observation, paused.retry, paused.stage], ['blocked', 'blocked', 'blocked']);
      assert.deepEqual([paused.sends, paused.effects, paused.beforeReconnect], [0, 0, 0], route + '/' + fault);
      assert.equal(paused.unrelatedIntact, true);
      assert.equal(paused.handback, 'blocked');
      assert.equal(paused.nativeEligible, false);
    }
    // A path check cannot prevent replacement between inspection and use.
    const late = await recoveryTrial(worker, route, 'swap-after-check');
    t.diagnostic(JSON.stringify(late));
    assert.deepEqual([late.observation, late.retry, late.sends, late.effects], ['blocked', 'blocked', 1, 1]);
    assert.equal(late.handback, 'blocked');
    assert.equal(late.nativeEligible, false);
    const row = await recoveryTrial(worker, route, 'rollback');
    t.diagnostic(JSON.stringify(row));
    assert.deepEqual([row.observation, row.retry, row.sends], ['blocked', 'blocked', 1]);
    assert.equal(row.effects, 1);
    assert.equal(row.nativeEligible, false);
    assert.equal(row.handback, 'blocked');

    // Control: the same-account fixture cannot fence a writer restoring both files.
    const control = await recoveryTrial(worker, route, 'rollback-both');
    assert.deepEqual([control.observation, control.sends, control.effects], ['approved', 2, 2]);
    assert.ok(control.warnings.includes('duplicate-send'));
    assert.equal(control.nativeEligible, false);
    assert.equal(control.handback, 'blocked');
  }
});

test('receiver rejects revoked workers, queued delegates and legacy writes at effect time', {
  skip: process.platform !== 'darwin' && 'requires the macOS Swift and SQLite toolchain',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    for (const [fault, sends, effects, rejected] of [
      ['swap-after-check', 1, 0, 1], ['delayed', 1, 0, 2],
      ['rollback-both', 2, 1, 1], ['legacy', 1, 1, 3],
    ]) {
      const row = await recoveryTrial(worker, route, fault, 'service', undefined, { fenced: true });
      t.diagnostic(JSON.stringify(row));
      assert.deepEqual([row.sends, row.effects, row.rejected], [sends, effects, rejected]);
      assert.equal(row.unrelatedIntact, true);
      assert.equal(row.targetRevision, effects ? firstLightII(route).revision : 'original');
      assert.equal(row.evidence.length, effects);
      assert.equal(row.nativeEligible, false);
      assert.equal(row.handback, 'blocked');
      if (fault === 'swap-after-check') {
        assert.deepEqual(row.trace.slice(2, 6), ['checked', 'provider-replaced', 'revoked', 'provider-queued']);
      }
      if (fault === 'delayed') {
        assert.deepEqual(row.trace.slice(2, 5), ['provider-queued', 'revoked', 'reconnect']);
      }
    }
  }
});

import { DatabaseSync } from 'node:sqlite';
import { makeReceiverStore } from '../../research/same-account/receiver-store.mjs';

function receiverFixture(t, route) {
  const root = mkdtempSync(join(tmpdir(), 'receiver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'receiver.db');
  const job = firstLightII(route);
  return { path, job, receiver: makeReceiverStore(path, 'permit', job) };
}

for (const route of ['cli', 'ax']) {
  test(route + ' outside receiver writes never earn permit attribution', t => {
    for (const revoked of [false, true]) {
      for (const sameRevision of [false, true]) {
        const { path, job, receiver } = receiverFixture(t, route);
        if (revoked) receiver.revoke();
        const revision = sameRevision ? job.revision : 'legacy';
        const outside = new DatabaseSync(path);
        try { outside.prepare('UPDATE project SET revision = ? WHERE name = ?').run(revision, job.destination); }
        finally { outside.close(); }
        receiver.dispatch('permit');
        const result = receiver.observe();
        assert.equal(result.targetRevision, revision);
        assert.equal(result.unrelatedIntact, true);
        assert.equal(result.rejected, 1);
        assert.deepEqual(result.trace, [{ kind: null, destination: job.destination, revision, origin: 'external' }]);
        assert.deepEqual(result.prior, result.trace);
      }
    }
  });

  for (const [operation, sql, revision] of [
    ['replace', "INSERT OR REPLACE INTO project VALUES (?, 'legacy')", 'legacy'],
    ['delete', 'DELETE FROM project WHERE name = ?', null],
  ]) {
    test(route + ' receiver records outside ' + operation + ' and revokes pending dispatch', t => {
      for (const unrelated of [false, true]) {
        const { path, job, receiver } = receiverFixture(t, route);
        const destination = unrelated ? 'unrelated' : job.destination;
        const outside = new DatabaseSync(path);
        try {
          outside.exec('PRAGMA recursive_triggers = OFF');
          outside.prepare(sql).run(destination);
          assert.equal(outside.prepare('SELECT count(*) AS count FROM permit').get().count, 0);
        } finally { outside.close(); }
        const before = receiver.observe();
        assert.deepEqual(before.trace, [{ kind: null, destination, revision, origin: 'external' }]);
        assert.deepEqual(before.prior, before.trace);
        assert.equal(before.targetRevision, unrelated ? 'original' : revision);
        assert.equal(before.unrelatedIntact, !unrelated);
        receiver.dispatch('permit');
        assert.deepEqual(receiver.observe(), { ...before, rejected: 1 });
      }
    });
  }

  test(route + ' restoring the receiver can erase revocation and hide a second effect', t => {
    const { path, job, receiver } = receiverFixture(t, route);
    const snapshot = readFileSync(path);
    receiver.dispatch('permit');
    const first = receiver.observe();
    assert.equal(first.targetRevision, job.revision);
    assert.equal(first.trace.length, 1);
    receiver.revoke();
    writeFileSync(path, snapshot);
    const restored = receiver.observe();
    assert.equal(restored.targetRevision, 'original');
    assert.deepEqual(restored.trace, []);
    receiver.dispatch('permit');
    const replay = receiver.observe();
    assert.deepEqual(replay, first);
    assert.ok([first, restored, replay].every(row => row.unrelatedIntact));
  });
}

import { boundRecoveryTrial } from '../../research/same-account/client-loss.mjs';
import { manifest } from '../../../scripts/research/public-surface/library.mjs';
import { history } from '../../research/observation/readback.mjs';

test('independent polls distinguish revoked deliveries from accepted writes', {
  skip: process.platform !== 'darwin' && 'requires macOS Swift and SQLite',
}, async t => {
  const worker = compileWorker(t);
  for (const route of ['cli', 'ax']) {
    for (const [fault, counts] of [
      ['swap-after-check', [0, 0, 0]], ['delayed', [0, 0, 0]],
      ['legacy', [0, 1, 1]], ['rollback-both', [0, 1, 1]],
    ]) {
      const job = { ...firstLightII(route), timeline: manifest, destination: manifest.destination,
        revision: manifest.revision, attempt: route + '-' + fault };
      const trial = await boundRecoveryTrial(worker, job, fault, 'service', undefined, true);
      const binding = { route: 'synthetic-witness', operation: job.job, attempt: job.attempt, sample: 2 };
      const before = { ...manifest, revision: 'original', unrelated: 'original' };
      const after = counts[2] ? { ...manifest, unrelated: 'original' } : before;
      const readings = history(before, after, binding, trial.polls);
      assert.deepEqual(readings.map(r => r.fields.revision), ['match', 'match', 'match']);
      assert.deepEqual(trial.polls.map(p => p.writes), counts);
      for (const r of readings) {
        assert.equal(r.fields.unrelated, 'match');
        assert.equal(r.fields.destination, 'match');
        assert.equal(r.active, 'unknown');
        assert.equal(r.terminal, false);
      }
      assert.equal(trial.handback, 'blocked');
    }
  }
});
