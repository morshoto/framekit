import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { inventory } from '../../../tests/research/team-a/inventory.mjs';
import { classify, exercise, profiles, manifest, scenarios } from './library.mjs';

test('only the pinned operator profile permits a simulation', () => {
  assert.equal(classify(profiles.installed), 'unavailable');
  assert.equal(classify(profiles.published), 'incompatible');
  assert.equal(classify(profiles.reported), 'simulation-only');
  for (const change of [{ build: 'other' }, { version: '13.0.1' }, { edition: null },
    { catalog: 1219 }, { helpSha256: 'other' }, { compatible: null }]) {
    assert.equal(classify({ ...profiles.reported, ...change }), 'unknown');
  }
  assert.equal(classify(null), 'unknown');
});

test('unqualified profiles never reach validation', async () => {
  for (const profile of [profiles.installed, profiles.published, {}, null]) {
    const result = await exercise('clean', profile);
    assert.equal(result.events.length, 0);
    assert.equal(result.lastConfirmed, null);
    assert.equal(result.native, false);
  }
});

test('manifest matches the shared silent 680-frame control and fixture digest', async () => {
  const expected = inventory('A').fixtures.find(f => f.id === 'silent-680');
  assert.deepEqual(manifest.occurrences, expected.expected);
  assert.deepEqual([manifest.width, manifest.height, manifest.fps, manifest.audio], [1920, 1080, 24, false]);
  assert.equal(manifest.frames, 680);
  const { createHash } = await import('node:crypto');
  assert.equal(manifest.occurrences[0].sourceDigest,
    createHash('sha256').update('toy-source-S').digest('hex'));
  const xml = await readFile(new URL('./silent-680.fcpxml', import.meta.url), 'utf8');
  assert.equal((xml.match(/<asset-clip /g) ?? []).length, 9);
});

test('only the matched export and confirmed release permit an open request', async () => {
  const result = await exercise('clean');
  assert.deepEqual(result.events.map(e => e.stage), ['validate', 'import', 'export', 'compare', 'release', 'open']);
  assert.equal(result.events[1].command, 'xml import --new');
  assert.equal(result.events[2].command, 'xml export');
  assert.equal(result.lastConfirmed, 'open-requested');
  assert.equal(result.contents, 'fixture-match');
  assert.equal(result.activeProject, 'unknown');
  assert.equal(result.native, false);
  assert.equal(result.target, manifest.destination);
  assert.equal(result.revision, manifest.revision);
  assert.ok(result.job && result.attempt && result.build && result.route && result.evidence.length);
  assert.notEqual(result.job, result.attempt);
});

for (const [scenario, stop, reason] of [
  ['invalid', 'validate', 'invalid-xml'], ['malformed', 'validate', 'invalid-response'],
  ['occupied', 'import', 'occupied'], ['alias', 'import', 'alias'], ['race', 'import', 'occupied'],
  ['locked', 'import', 'lock'], ['gui-open', 'import', 'gui-owner'], ['upgrade', 'import', 'upgrade'],
  ['missing-media', 'import', 'missing-media'], ['warning', 'import', 'warning'],
  ['interrupted', 'import', 'unknown-outcome'], ['permission', 'import', 'process-error'],
  ['lost-export', 'export', 'wrong-output'], ['drift', 'compare', 'mismatch'],
  ['wrong-project', 'compare', 'mismatch'], ['unreleased', 'release', 'ownership-unknown'],
]) {
  test(`${scenario} stops at ${stop} without fallback or retry`, async () => {
    assert.ok(scenarios.includes(scenario));
    const result = await exercise(scenario);
    assert.equal(result.reason, reason);
    assert.equal(result.events.at(-1).stage, stop);
    assert.equal(result.activeProject, 'unknown');
    assert.ok(result.events.filter(e => e.stage === 'import').length <= 1);
    assert.equal(result.events.some(e => /update|replace|--into|open/.test(e.command)), false);
    if (['occupied', 'alias', 'race'].includes(scenario)) assert.equal(result.priorPreserved, true);
    if (scenario === 'interrupted') {
      assert.equal(result.events.at(-1).exit, null);
      assert.equal(result.lastConfirmed, 'validate');
      assert.equal(result.ownership, 'unknown');
    }
    if (scenario === 'warning') assert.deepEqual(result.warnings, ['synthetic warning']);
    if (stop === 'compare') assert.equal(result.events[2].exit, 0);
    if (stop !== 'release') assert.notEqual(result.contents, 'fixture-match');
  });
}

test('unknown scenarios never fall through to a clean trial', async () => {
  await assert.rejects(exercise('unknown'), /unknown scenario/);
});

test('the suite is replayable and keeps job identities separate', async () => {
  const runs = await Promise.all(scenarios.map(name => exercise(name)));
  assert.equal(new Set(runs.map(r => r.job)).size, runs.length);
  assert.deepEqual(runs.filter(r => r.lastConfirmed === 'open-requested').map(r => r.scenario), ['clean']);
  assert.deepEqual(await exercise('clean'), runs.find(r => r.scenario === 'clean'));
});

test('even stopped trials cite their profile', async () => {
  for (const name of scenarios) {
    const trial = await exercise(name);
    assert.ok(trial.evidence.some(item => item.sha256 === profiles.reported.helpSha256));
    assert.equal(trial.revision, manifest.revision);
  }
});

test('the hashed manifest cannot be mutated between trials', () => {
  assert.throws(() => { manifest.occurrences[0].source[0] = 10; }, TypeError);
  assert.throws(() => { manifest.revision = 'new'; }, TypeError);
});

test('a caller cannot alter a later warning replay', async () => {
  const trial = await exercise('warning');
  trial.warnings.length = 0;
  assert.equal((await exercise('warning')).reason, 'warning');
});

test('mutating returned drift evidence cannot change the next trial', async () => {
  const trial = await exercise('drift');
  trial.evidence.find(item => item.change).change[1] = '768/24s';
  assert.equal((await exercise('drift')).reason, 'mismatch');
});
