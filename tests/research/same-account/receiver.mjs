// No sender state, policy, or claim counts enter this observation.
// Keep transient effects even if a later write restores the original value.
export function makeReceiver(expected, expectedDigest) {
  const trace = [];
  const state = { browser: 'original', unrelated: 'original', path: expected, xmlDigest: expectedDigest, focus: 'Browser' };
  function apply(kind, origin) {
    if (kind === 'return') kind = state.focus === 'Save' ? 'save' : 'browser';
    if (kind === 'browser') state.browser = 'changed';
    if (kind === 'save') state.unrelated = 'saved';
    if (kind === 'replace') state.path = 'other-library';
    if (kind === 'xml-swap') state.xmlDigest = 'substituted';
    trace.push({ kind, origin, destination: state.path, xmlDigest: state.xmlDigest });
  }
  function observe() {
    const prior = trace.filter(event => event.origin !== 'approved');
    const opens = trace.filter(event => event.kind === 'open');
    const unrelatedIntact = state.unrelated === 'original' && state.browser === 'original';
    return {
      trace: structuredClone(trace), prior: structuredClone(prior), opens: opens.length, unrelatedIntact,
      clean: !prior.length && unrelatedIntact && opens.length === 1 && opens[0].destination === expected &&
        opens[0].xmlDigest === expectedDigest,
    };
  }
  return {
    apply, observe,
    focusSave: () => { state.focus = 'Save'; },
    matches: () => state.path === expected && state.xmlDigest === expectedDigest,
  };
}
