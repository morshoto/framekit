import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadAll } from 'js-yaml';

const read = path => readFileSync(path, 'utf8');
const packages = loadAll(read('pnpm-lock.yaml')).flatMap(doc => Object.keys(doc.packages ?? {}));

test('GHSA-qxr8-q827-836c excludes affected glob releases on every path', () => {
  assert.deepEqual(packages.filter(key => /^glob@(?:13\.0\.(?:[5-9]|\d{2,})|14\.0\.[0-5])$/.test(key)), []);
});

test('GHSA-wp8c-jm64-5g84 excludes vulnerable parse5 releases', () => {
  assert.deepEqual(packages.filter(key => /^parse5@(?:7\.|8\.0\.|8\.1\.0$)/.test(key)), []);
});

test('CLI toolchain assertions follow pinned workspace versions', () => {
  for (const tool of ['tsx', 'typescript']) {
    const version = JSON.parse(read('package.json')).devDependencies[tool];
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(JSON.parse(read('apps/cli/package.json')).devDependencies[tool], version);
    assert.ok(!read('tests/cli/cli-workspace-identity.test.ts').includes('"' + version + '"'));
  }
});
