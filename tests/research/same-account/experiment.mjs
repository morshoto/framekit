import { decide, proof, scope } from './decision.mjs';
import { makeReceiver } from './receiver.mjs';

// Uncooperative clients know only their original entry points. In particular,
// the accepted callback retains its original capability across sender death.
function legacySchedule(post) {
  const queued = () => post('open', 'accepted-delegate');
  const persisted = JSON.stringify({ kind: 'browser' });
  const paused = function* () {
    yield;
    post('browser', 'legacy-mcp');
  }();
  paused.next();
  return {
    paused: () => paused.next(),
    accepted: queued,
    restored: () => post(JSON.parse(persisted).kind, 'restored-client'),
    return: () => post('return', 'system-events'),
    interpreter: () => post('return', 'running-interpreter'),
    concurrent: () => post('open', 'document-open'),
    late: () => post('open', 'document-open'),
    socket: () => post('open', 'bridge'),
    replacement: () => post('replace', 'path-writer'),
  };
}

export function effectGate(receiver, policy, valid) {
  const token = Symbol('one receiver-owned operation');
  let active = false;
  let spent = false;
  function post(kind, source) {
    const approved = source === token;
    const protectedEffect = policy === 'receiver' ||
      (policy === 'document' && ['open', 'replace'].includes(kind));
    if (active && protectedEffect) {
      if (!approved || spent || !valid() || !receiver.matches()) return false;
      spent = true;
    }
    receiver.apply(kind, approved ? 'approved' : source);
    return true;
  }

  const old = legacySchedule(post);
  active = true;
  receiver.focusSave();
  return {
    old, open: () => post('open', token),
    controlled: () => active && policy === 'receiver' && valid() && receiver.matches(),
    loseControl: () => { active = false; },
  };
}

// Deterministic interleavings. Only "receiver" assumes mandatory mediation
// at every effect. The other policies are intentionally vulnerable controls.
export function run(policy, fault) {
  const receiver = makeReceiver(scope.destination, scope.xmlDigest);
  let evidence = proof;
  const request = { ...scope };
  const tick = fault === 'expired' ? 20 : 10;
  const valid = () => decide(request, evidence, tick).eligibility === 'simulation-only';
  const gate = effectGate(receiver, policy, valid);
  const { old } = gate;
  if (fault === 'stale') request.epoch = 'boot-1/window-7';
  if (fault === 'wrong-target') request.destination = 'other-library';
  if (fault === 'corrupt') evidence = null;

  // Only the claim survives replacement of the sender. This is a model,
  // not an implementation of C's persistence or atomic claim protocol.
  const journal = { claims: 0 };
  function sender() {
    return () => {
      if (journal.claims) return 'inspect-only';
      if (!valid() || !receiver.matches()) return 'rejected';
      journal.claims++;
      if (fault === 'crash-before') return 'terminated';
      if (fault === 'lost-before') evidence = null;
      if (fault === 'rollover') request.epoch = 'boot-3/window-1';
      if (fault === 'swap-after-check') receiver.apply('replace', 'path-writer');
      if (fault === 'xml-swap') receiver.apply('xml-swap', 'path-writer');
      if (fault !== 'late' && !(policy === 'launch' && fault === 'restored')) old[fault]?.();
      if (!gate.open()) return 'inspect-only';
      if (fault === 'crash-after' || fault === 'restart-delegate') return 'terminated';
      if (fault === 'lost-reply') return 'inspect-only';
      if (fault === 'late') old.late();
      if (fault === 'lost-verification' || fault === 'fail-open') {
        if (fault === 'fail-open') gate.loseControl();
        evidence = null;
        old.accepted();
      }
      if (!valid() || fault === 'failed-readback' || !receiver.observe().clean) return 'inspect-only';
      return 'verified';
    };
  }
  let status = sender()();
  if (journal.claims) {
    const restart = sender()();
    if (restart !== 'inspect-only') throw new Error('restart attempted another delivery');
    if (fault === 'restart-delegate') old.accepted();
    if (status === 'terminated') status = restart;
  }
  return { status, claims: journal.claims, observation: receiver.observe() };
}
