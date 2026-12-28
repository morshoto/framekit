import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compareReports } from './compare.mjs';
const base = JSON.parse(await readFile('tests/fixtures/final-cut-supported-read-probe-10.7.1.json', 'utf8'));

test('identical reports record identity and cannot promote capability', () => {
  const result = compareReports(base, structuredClone(base));
  assert.equal(result.surfaceChanged, false);
  assert.equal(result.current.version, '10.7.1');
  assert.equal(result.canonicalCapabilityPromoted, false);
});

test('new declarations are reported but not promoted', () => {
  const current = structuredClone(base);
  current.finalCut.version = '99.0';
  current.supportedSurfaces.appleEvents.classes[0].properties.push({name:'new feature',access:'r'});
  current.classification.canonicalCapabilityPromoted = true;
  const result = compareReports(base, current);
  assert.equal(result.surfaceChanged, true);
  assert.equal(result.current.version, '99.0');
  assert.equal(result.canonicalCapabilityPromoted, false);
});

test('missing or malformed evidence fails closed', () => {
  assert.throws(() => compareReports(base, {}), /invalid report/);
  const current = structuredClone(base);
  current.classification.classification = 'unsupported/unknown';
  assert.equal(compareReports(base, current).current.classification, 'unsupported/unknown');
  assert.equal(compareReports(base, current).canonicalCapabilityPromoted, false);
});

test('rejects malformed version and dictionary collections', () => {
  const malformedVersion = structuredClone(base);
  malformedVersion.finalCut.version = { injected: true };
  assert.throws(() => compareReports(base, malformedVersion), /invalid report/);
  const malformedDictionary = structuredClone(base);
  malformedDictionary.supportedSurfaces.appleEvents.classes = null;
  assert.throws(() => compareReports(base, malformedDictionary), /invalid report/);
});

test('requires a build identity and a structured extension declaration on both sides', () => {
  for (const corrupt of [
    report => { delete report.finalCut.build; },
    report => { report.finalCut.build = ''; },
    report => { report.supportedSurfaces.workflowExtension = true; },
    report => { report.supportedSurfaces.workflowExtension.host.interfaces = {}; },
    report => { report.supportedSurfaces.workflowExtension.stateFields = [false]; },
  ]) {
    const invalid = structuredClone(base);
    corrupt(invalid);
    assert.throws(() => compareReports(invalid, base), /invalid report/);
    assert.throws(() => compareReports(base, invalid), /invalid report/);
  }
});

test('explicit missing app is unknown, never a surface change', () => {
  const missing = structuredClone(base);
  for (const key of Object.keys(missing.finalCut)) missing.finalCut[key] = null;
  missing.classification.classification = 'unsupported/unknown';
  missing.supportedSurfaces.appleEvents = { accessGroups: [], commands: [], classes: [] };
  for (const pair of [[base, missing], [missing, base]]) {
    const result = compareReports(...pair);
    assert.equal(result.surfaceChanged, null);
    assert.equal(result.canonicalCapabilityPromoted, false);
  }
});

test('incomplete identities and malformed declarations cannot look like changes', () => {
  for (const corrupt of [
    r => { r.finalCut.build = null; },
    r => { r.finalCut.version = ''; },
    r => { r.supportedSurfaces.workflowExtension.host.interfaces = [true]; },
    r => { r.supportedSurfaces.workflowExtension.host.observerCallbacks = [42]; },
    r => { r.supportedSurfaces.appleEvents.classes[0].properties = [null]; },
    r => { r.classification.classification = 'verified'; },
  ]) {
    const broken = structuredClone(base);
    corrupt(broken);
    assert.throws(() => compareReports(base, broken), /invalid report/);
    assert.throws(() => compareReports(broken, base), /invalid report/);
  }
});
