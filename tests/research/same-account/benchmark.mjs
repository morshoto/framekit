import { offlineJob } from '../../../adapters/final-cut/typescript/src/offline-delivery.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock } from 'node:test';
import { DeliveryJournal, digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { observation } from '../../../scripts/benchmarks/first-light-destination.ts';
import { session } from './delivery.mjs';
import { firstLightScope, proof } from './decision.mjs';
import { makeReceiver } from './receiver.mjs';
import { effectGate } from './experiment.mjs';

export const request = Object.freeze({
  job: 'fixture-job', operation: 'fixture-operation', attemptId: 'fixture-attempt', simulate: true,
  destination: 'file:///fixtures/Review.fcpbundle', event: 'Morning Ritual', project: 'First Light',
});

export function fakeReceiver(root, fault, expected = firstLightScope) {
  const { destination, xmlDigest } = expected;
  const receipt = join(root, 'received-' + digest(destination));
  const receiver = makeReceiver(destination, xmlDigest);
  const escaped = [];
  let gate;
  return {
    escaped, observe: receiver.observe,
    activate(valid) { gate = effectGate(receiver, 'receiver', valid); },
    controlled: () => gate.controlled(),
    open(text, attemptId) {
      if (fault === 'after') process.exit(72);
      if (fault === 'interference') {
        const control = makeReceiver(destination, xmlDigest);
        const unprotected = effectGate(control, 'broker', () => true);
        for (const attack of ['return', 'accepted', 'paused']) {
          unprotected.old[attack]();
          gate.old[attack]();
        }
        escaped.push(...control.observe().prior.map(event => event.kind));
      }
      if (digest(text) !== xmlDigest) receiver.apply('xml-swap', 'path-writer');
      if (!gate.open()) throw Error('RECEIVER_REFUSED');
      writeFileSync(receipt, JSON.stringify({ text, attemptId, destination }), { flag: 'wx' });
      if (fault === 'lost' || fault === 'restart') throw Error('LOST_ACK');
      return 'acknowledged';
    },
    read() {
      appendFileSync(join(root, 'checks'), '1');
      if (fault === 'interrupted') throw Error('INTERRUPTED');
      const record = JSON.parse(readFileSync(receipt, 'utf8'));
      return { ...record, clean: receiver.observe().clean };
    },
  };
}

export function start(root, receiver, fault, modify = () => {}) {
  const snapshot = structuredClone(observation);
  const consent = { scope: firstLightScope, operation: 'fixture-operation', attemptId: 'fixture-attempt',
    expiresAt: Date.now() + 60000 };
  const environment = {
    receiver, observe: () => structuredClone(snapshot), epoch: 'boot-2/window-7',
    builds: { mcpBuild: 'fixture-mcp', extensionBuild: 'extension', editorBuild: fault === 'build' ? 'other' : 'editor' },
    evidence: fault === 'missing' ? undefined : { ...proof, scope: firstLightScope, continuous: fault !== 'both' },
    tick: () => fault === 'expired' ? proof.until : proof.from, consent: fault === 'no-consent' ? undefined : consent,
  };
  const changes = modify(environment, snapshot);
  const client = session(root, { ...request, simulate: fault !== 'local',
    destination: fault === 'request' ? 'file:///fixtures/Other.fcpbundle' : request.destination, ...changes }, environment);
  if (fault === 'xml') appendFileSync(offlineJob(root, 'fixture-job').path('review.fcpxml'), ' ');
  if (fault === 'destination') snapshot.destinationUrl = 'file:///fixtures/Other.fcpbundle';
  if (fault === 'media') snapshot.media[0].identity = 'replacement';
  return client;
}

async function exercise(client, fault, root) {
  const { delivery, sender, binding, attemptId } = client;
  const clock = fault === 'stale' ? mock.method(Date, 'now', () => binding.expiresAt) : undefined;
  try {
    const first = delivery.execute(binding, attemptId);
    if (fault === 'before') process.exit(71); // preflight awaits bytes, claim has not been published
    let stale;
    if (fault === 'overwrite') {
      const { identity } = JSON.parse(readFileSync(join(root, digest(binding.jobId) + '.1')));
      const writer = new DeliveryJournal(root, binding.jobId, identity);
      const checkpoint = writer.read();
      assert.equal(checkpoint.phase, 'preflight');
      stale = () => writer.append(checkpoint, 'rejected-before-dispatch');
    }
    if (fault === 'concurrent') {
      const duplicate = await sender().execute(binding, attemptId);
      assert.equal(duplicate.phase, 'preflight');
    }
    const result = await first;
    if (stale) assert.equal(stale(), false);
    if (result.phase !== 'acknowledged') return result;
    if (fault === 'readback') {
      const file = join(root, 'received-' + digest(binding.destinationUrl));
      const record = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...record, attemptId: 'unrelated' }));
    }
    return await client.verify(binding, attemptId);
  } finally { clock?.mock.restore(); }
}

// A clean client knows only the job request. No receiver or capability service
// exists in the status process. Compare the entire store, including the journal.
function inspectFresh(root, expected) {
  const snapshot = () => readdirSync(root).sort().map(name => [name, digest(readFileSync(join(root, name)))]);
  const before = snapshot();
  const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), root, 'status'],
    { input: JSON.stringify({ job: request.job }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.phase, expected.phase);
  assert.equal(report.next, expected.nextAction);
  return { ...report, savedStateIntact: isDeepStrictEqual(snapshot(), before) };
}

export async function benchmark(fault) {
  if (!['eligible','search','publish','both','missing','stale','xml','destination','media','concurrent',
    'before','after','lost','interrupted','overwrite','expired','interference','restart','build','local',
    'readback','request','no-consent'].includes(fault)) throw Error('UNKNOWN_SCENARIO');
  const root = mkdtempSync(join(tmpdir(), 'first-light-'));
  const file = name => join(root, name);
  const contents = name => existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '';
  const history = () => JSON.stringify([contents('search'), contents('publish')]);
  try {
    if (fault !== 'publish') writeFileSync(file('search'), JSON.stringify({ version: 2, query: 'private-query' }));
    if (fault !== 'search') writeFileSync(file('publish'), JSON.stringify({ version: 3, token: 'private-token' }));
    const original = history();
    const receiver = fakeReceiver(root, fault);
    if (fault === 'before' || fault === 'after') {
      const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), root, fault],
        { encoding: 'utf8' });
      assert.equal(child.status, fault === 'before' ? 71 : 72, child.stderr);
    }
    const client = start(root, receiver, fault);
    let attempt = client.attempt;
    if (client.delivery) attempt = await exercise(client, fault, root);
    const fresh = ['eligible', 'restart'].includes(fault) ? inspectFresh(root, attempt) : undefined;
    const diagnostics = fresh?.diagnostics ?? (client.delivery ? client.diagnostics(attempt) : client.diagnostics);
    const phases = readdirSync(root).filter(name => name.startsWith(digest(firstLightScope.job) + '.'))
      .map(name => JSON.parse(contents(name)).phase);
    const observation = receiver.observe();
    assert.equal(observation.opens, Number(existsSync(file('received-' + digest(firstLightScope.destination)))));
    assert.deepEqual(observation.prior, []);
    const mismatch = client.reason === 'request-mismatch';
    if (mismatch) assert.ok(!existsSync(offlineJob(root, request.job).path('review.fcpxml')));
    else if (!attempt) assert.ok(diagnostics.availableActions.includes('retrieve'));
    else if (attempt.nextAction !== 'none') assert.equal(attempt.nextAction, diagnostics.recommendedNextAction);
    return {
      state: mismatch ? client.reason : attempt?.phase ?? 'local-only', claims: phases.filter(p => p === 'dispatch-claimed').length,
      operation: attempt?.operationId, acknowledgments: phases.filter(p => p === 'acknowledged').length,
      recovery: diagnostics.attempt.outcome, opens: observation.opens, verifications: contents('checks').length,
      next: mismatch ? diagnostics.recommendedNextAction : attempt?.nextAction ?? 'retrieve', historyIntact: history() === original,
      unrelatedIntact: observation.unrelatedIntact, trace: client.trace, escaped: receiver.escaped, diagnostics,
      reason: client.reason, statusTrace: fresh?.trace, savedStateIntact: fresh?.savedStateIntact,
    };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , root, fault] = process.argv;
  if (fault === 'complete') {
    const client = start(root, fakeReceiver(root));
    await exercise(client, fault, root);
  } else if (fault === 'approve') {
    start(root, fakeReceiver(root), fault, e => { e.consent.expiresAt = Number(process.argv[4]); });
  } else if (fault === 'status') {
    const { trace, attempt, diagnostics, checkpoint, reason } = session(root, JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify({ trace, reason, phase: attempt?.phase ?? checkpoint ?? "unknown", next: attempt?.nextAction ?? "inspect", diagnostics }));
  } else {
    if (!['before', 'after'].includes(fault)) throw Error('Expected crash fixture');
    await exercise(start(root, fakeReceiver(root, fault), fault), fault, root);
  }
}
