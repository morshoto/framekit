import { makeReceiver } from '../same-account/receiver.mjs';
import { scope } from '../same-account/decision.mjs';

// Logical schedule only. Assume an old delegate already accepted a capability.
// Quarantine holds it during verification. What happens after handback?
export function simulate(policy, effect, changeFocus = true) {
  const receiver = makeReceiver(scope.destination, scope.xmlDigest);
  const saved = { oldestAllowed: 1 };
  let authority = { ...saved };
  let attempts = 0;
  const delegatedEpoch = 1;
  const resume = () => {
    attempts++;
    if (effect === 'user') receiver.apply('return', 'user');
    else if (delegatedEpoch >= authority.oldestAllowed) receiver.apply(effect, 'delegate');
  };

  receiver.apply('open', 'approved');
  const snapshot = receiver.observe();
  // Hypothetical receiver-wide revocation, including queued callbacks.
  if (policy !== 'expiry') authority.oldestAllowed = 2;
  if (policy === 'rollback') authority = { ...saved };
  if (changeFocus) receiver.focusSave();
  resume();
  return { snapshot, final: receiver.observe(), attempts };
}
