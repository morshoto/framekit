import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectSources } from './inspect.mjs';

const sources = {
  patch: 'Injects it into the FCP binary (LC_LOAD_DYLIB)\ncodesign --force',
  server: '@selector(undoManager)\nif (um) {\n[um beginUndoGrouping];',
  contents: 'hs.axuielement\nAXUIElementDestroyed',
  version: 'fcp.EARLIEST_SUPPORTED_VERSION = semver("10.4.4")',
};

test('reports pinned source anchors without claiming runtime guarantees', () => {
  const report = inspectSources(sources);
  assert.equal(report.anchors.injection, true);
  assert.equal(report.anchors.signing, true);
  assert.equal(report.anchors.undoManager, true);
  assert.equal(report.anchors.accessibility, true);
  assert.equal(report.anchors.versionFloor, true);
  assert.equal(report.hashes.patch.length, 64);
  assert.equal(report.runtimeVerified, false);
  assert.equal(report.recoveryVerified, false);
});

test('missing anchors remain unknown instead of proving absence', () => {
  const report = inspectSources({ ...sources, server: '', patch: '' });
  assert.equal(report.anchors.injection, false);
  assert.equal(report.anchors.undoManager, false);
  assert.equal(report.runtimeVerified, false);
  assert.equal(report.recoveryVerified, false);
});

test('rejects missing or non-text source inputs', () => {
  assert.throws(() => inspectSources({ ...sources, contents: null }), /invalid source/);
});

test('surfaces selected-item original-media and fallback anchors independently', () => {
  const source = 'selectedClip = items[0];\nNSSelectorFromString(@"originalMediaURL")\nNSSelectorFromString(@"currentRep")';
  const report = inspectSources({ ...sources, server: source });
  assert.equal(report.anchors.selectedFirst, true);
  assert.equal(report.anchors.originalMediaUrl, true);
  assert.equal(report.anchors.currentRepresentation, true);
  assert.equal(report.runtimeVerified, false);
});

test('flags bounded enumeration, swizzle scheduling and transient handles as source anchors', () => {
  const server = 'timeline.getDetailedState\nSpliceKit_installEffectDragSwizzlesNow();\nNSInteger limit = [params[@"limit"] integerValue] ?: 200;\nstatic NSMutableDictionary<NSString *, id> *sHandleMap';
  const report = inspectSources({ ...sources, server });
  assert.equal(report.anchors.detailedState, true);
  assert.equal(report.anchors.swizzleInstaller, true);
  assert.equal(report.anchors.defaultLimit, true);
  assert.equal(report.anchors.handleMap, true);
  assert.equal(report.recoveryVerified, false);
});

test('reads the pinned object even when a local replacement exists', async t => {
  const { source } = await import('./inspect.mjs');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pinned-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const value of ['original', 'replacement']) {
    writeFileSync(join(dir, 'sample'), value);
    git('add', 'sample');
    git('commit', '-qm', value);
  }
  const pinned = git('rev-parse', 'HEAD^');
  git('replace', pinned, 'HEAD');
  assert.equal(git('show', pinned + ':sample'), 'replacement');
  assert.equal(source(dir, pinned, 'sample'), 'original');
});
