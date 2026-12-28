// Standalone synthetic editor. No AX, clipboard, XML, process or filesystem operations.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { fileURLToPath } from 'node:url';
import { manifest } from '../public-surface/library.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const original = { id: 'S', name: 'source.mov', url: manifest.source, digest: digest('toy-source-S') };
const other = { id: 'other', name: original.name, url: 'file:///other/source.mov', digest: digest('other') };
const target = { library: manifest.destination, event: manifest.event, project: manifest.project, sequence: 'seq-P' };
const sensitive = new Set(['new-library', 'new-event', 'new-project', 'register', 'select-range', 'append', 'trim', 'undo']);

const faults = {
  'focus-switch': ax => { ax.frontmost = 'Other'; },
  'wrong-selection': ax => { ax.browser.selected = other.id; },
  'ambiguous-source': ax => { ax.browser.items.push({ ...original, id: 'second-handle' }); },
  'stale-revision': ax => { ax.timeline.revision++; },
  modal: ax => { ax.sheet = true; },
  'wrong-project': ax => { ax.active.project = 'adjacent'; },
  'wrong-range': ax => { ax.browser.range[0]++; },
};
export const scenarios = Object.freeze(['clean', ...Object.keys(faults), 'append-timeout', 'drift', 'foreign-undo']);

function identify(browser, row) {
  return browser.items.filter(item => item.url === manifest.source && item.digest === row.sourceDigest);
}

function guard(ax, revision) {
  if (ax.frontmost !== 'Editor') return 'focus-switch';
  if (ax.sheet) return 'modal';
  if (!equal(ax.active, target)) return 'wrong-project';
  if (ax.timeline.revision !== revision) return 'stale-revision';
}

function checkSelection(browser, row) {
  const matches = identify(browser, row);
  if (matches.length !== 1) return 'ambiguous-source';
  if (browser.selected !== matches[0].id) return 'wrong-selection';
  if (!equal(browser.range, row.source)) return 'wrong-range';
}

// Compute effects from the Browser and current end, independently of expected offsets.
function append({ browser, timeline }) {
  const item = browser.items.find(candidate => candidate.id === browser.selected);
  const [start, end] = browser.range;
  const offset = timeline.rows.at(-1)?.timeline[1] ?? 0;
  timeline.rows.push({
    project: timeline.project, occurrenceId: 'o' + (timeline.rows.length + 1),
    sourceDigest: item.digest, source: [start, end], timeline: [offset, offset + end - start],
  });
  timeline.revision++;
}

function reconnect(serialized) {
  const attempt = JSON.parse(serialized);
  return { decision: attempt.outcome === 'unknown' ? 'hold' : 'inspect',
    job: attempt.job, attempt: attempt.id, handlesValid: false, dispatches: 0 };
}

export function simulate(scenario) {
  if (!scenarios.includes(scenario)) throw new Error('unknown scenario');
  const job = 'xml-free-' + scenario;
  const attempt = job + '-1';
  const prior = { project: 'adjacent', revision: 7, rows: [{ id: 'existing' }] };
  const ax = { frontmost: null, sheet: false, active: {}, prior: structuredClone(prior),
    browser: { items: [other] }, timeline: { revision: 0, rows: [] } };
  const { browser, timeline } = ax;
  const trace = [];
  let confirmed = 0;
  let lastConfirmed = null;
  let assembled = null;
  let trimmed = null;

  function record(action, outcome = 'confirmed', details = {}) {
    trace.push({ action, outcome, revision: outcome === 'unknown' ? null : timeline.revision,
      focusSensitive: sensitive.has(action), support: 'unverified', ...details });
    if (outcome === 'confirmed') lastConfirmed = action;
  }
  function finish(status, reason = null) {
    const unknown = status === 'unknown';
    return {
      scenario, job, attempt, route: 'xml-free', build: 'synthetic-1', native: false, xml: 'none',
      target: target.library, identity: { ...target }, revision: manifest.revision,
      status, reason, lastConfirmed, trace, focusSensitive: trace.filter(e => e.focusSensitive && e.outcome !== 'blocked').length,
      priorPreserved: equal(prior, ax.prior), assembled, trimmed,
      observed: unknown ? null : structuredClone(timeline.rows),
      ...(unknown ? { oracle: timeline.rows, restart: reconnect(JSON.stringify({ job, id: attempt, outcome: status })) } : {}),
      evidence: ['trace', 'manifest', 'priorPreserved'], warnings: reason ? [reason] : [],
      unknowns: ['native support', 'receiver terminality', 'late effects', 'native source identity'],
    };
  }
  function block(action, reason) {
    record(action, 'blocked', { reason });
    return finish('blocked', reason);
  }

  ax.frontmost = 'Editor';
  record('launch');
  for (const key of ['library', 'event', 'project']) {
    ax.active[key] = target[key];
    record('new-' + key, 'confirmed', { value: target[key] });
  }
  ax.active.sequence = target.sequence;
  timeline.project = ax.active.project;
  browser.items.push(original);
  record('register', 'confirmed', { sourceDigest: original.digest });

  for (const [i, row] of manifest.occurrences.entries()) {
    const matches = identify(browser, row);
    if (matches.length !== 1) return block('identify', 'ambiguous-source');
    record('identify', 'confirmed', { handle: matches[0].id, occurrence: row.occurrenceId });
    browser.selected = matches[0].id;
    browser.range = [...row.source];
    record('select-range', 'confirmed', { source: [...browser.range] });

    if (i === 1) faults[scenario]?.(ax);
    const problem = guard(ax, confirmed) ?? checkSelection(browser, row);
    if (problem) return block('guard-append', problem);
    append(ax);
    if (i === 1 && scenario === 'append-timeout') {
      record('append', 'unknown');
      return finish('unknown', scenario);
    }
    record('append', 'confirmed', { occurrence: row.occurrenceId });
    if (i === 1 && scenario === 'drift') timeline.rows[i].source[0]++;
    const mismatch = guard(ax, confirmed + 1);
    if (mismatch || !equal(timeline.rows, manifest.occurrences.slice(0, i + 1))) {
      return block('verify-active', mismatch ?? 'drift');
    }
    confirmed++;
    record('verify-active');
  }

  assembled = structuredClone(timeline.rows);
  const undo = { owner: attempt, revision: confirmed + 1, before: structuredClone(timeline.rows) };
  const last = timeline.rows.at(-1);
  last.timeline[1]--;
  last.source[1]--;
  timeline.revision++;
  record('trim', 'confirmed', { occurrence: last.occurrenceId, frames: -1 });
  trimmed = structuredClone(timeline.rows);
  const expected = structuredClone(assembled);
  expected.at(-1).source[1]--;
  expected.at(-1).timeline[1]--;
  if (guard(ax, undo.revision) || !equal(trimmed, expected)) return block('verify-trim', 'drift');
  record('verify-trim');

  if (scenario === 'foreign-undo') undo.owner = 'other-job';
  const problem = guard(ax, undo.revision);
  if (problem || undo.owner !== attempt) return block('guard-undo', problem ?? 'foreign-undo');
  timeline.rows = undo.before;
  timeline.revision++;
  record('undo');
  if (guard(ax, undo.revision + 1) || !equal(timeline.rows, assembled)) return block('verify-undo', 'drift');
  record('verify-undo');
  return finish('simulated');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify({ manifest, trials: scenarios.map(simulate) }, null, 2));
}
