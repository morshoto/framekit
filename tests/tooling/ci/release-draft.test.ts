import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sha = 'a'.repeat(40);
const tag = 'v0.3.3';
const temporary = 'untagged-9cf8399e5b27b2efd8a4';
const generated = '<!-- Release notes generated -->\n\n';
const raw = generated + "## What's Changed\n* fix\n";
const prepared = generated + '<!-- Framekit formatted release notes -->\n\n## Changelog\n* fix\n';

async function fixture() {
	const { bindDraft } = await import('../../../.github/release/bind-draft.mjs' as string);
	const draft = { id: 7, name: tag, draft: true, prerelease: false, assets: [] as unknown[],
		target_commitish: sha, tag_name: temporary, body: raw, updated_at: 'original' };
	const writes: unknown[] = [];
	const delays: number[] = [];
	const run = (overrides = {}) => bindDraft(tag, sha, '0.3.3', {
		list: () => [{ ...draft }], read: () => ({ ...draft }), reachableTag: () => sha,
		prepare: () => prepared, sleep: (ms: number) => delays.push(ms),
		patch: (id: number, patch: object) => { writes.push([id, patch]); Object.assign(draft, patch); },
		...overrides,
	});
	return { draft, run, writes, delays };
}

test('draft readback distinguishes the simulated tag, notes and combined persistence failures', async () => {
	for (const [tag_name, body, code] of [[temporary, prepared, 'DRAFT_TAG'],
		[tag, raw, 'DRAFT_NOTES'], [temporary, raw, 'DRAFT_TAG_AND_NOTES']]) {
		const { draft, run, delays } = await fixture();
		let writes = 0;
		assert.throws(() => run({ patch() { writes++; Object.assign(draft, { tag_name, body }); } }), { code });
		assert.equal(writes, 1);
		assert.deepEqual(delays, [250, 1000, 2000]);
	}
});

test('draft readback accepts only generated line endings and terminal newlines and converges without writes', async () => {
	const { draft, run, writes } = await fixture();
	run();
	draft.body = prepared.replaceAll('\n', '\r\n') + '\r\n';
	run();
	assert.equal(writes.length, 1);
	draft.body = prepared.trimEnd();
	run();
	assert.equal(writes.length, 1);
	draft.body = prepared.replace('* fix', '* fixed');
	assert.throws(() => run(), { code: 'DRAFT_NOTES' });
	assert.equal(writes.length, 1);
});

test('draft reconciliation rechecks immutable snapshots and target before patching', async () => {
	for (const delta of [{ body: 'manual' }, { updated_at: 'edited' }, { assets: [{}] },
		{ id: 21 }, { draft: false }, { prerelease: true }, { target_commitish: 'main' }]) {
		const { draft, run, writes } = await fixture();
		assert.throws(() => run({ prepare() { Object.assign(draft, delta); return prepared; } }));
		assert.equal(writes.length, 0);
	}
	const { run, writes } = await fixture();
	assert.throws(() => run({ reachableTag: () => 'b'.repeat(40) }), { code: 'DRAFT_TARGET' });
	assert.equal(writes.length, 0);
});

test('ambiguous draft write polls by ID without replaying and masks transport errors', async () => {
	for (const committed of [true, false]) {
		const { run, draft, delays } = await fixture();
		let writes = 0;
		const execute = () => run({
			patch() { writes++; throw new Error('private text'); },
			read(id: number) {
				assert.equal(id, 7);
				if (committed && delays.length === 2) Object.assign(draft, { tag_name: tag, body: prepared });
				return { ...draft };
			},
		});
		if (committed) assert.equal(execute().tag_name, tag);
		else assert.throws(execute, { code: 'DRAFT_AMBIGUOUS_WRITE', message: 'DRAFT_AMBIGUOUS_WRITE' });
		assert.equal(writes, 1);
		assert.ok(delays.length >= 2);
	}
	const { run } = await fixture();
	assert.throws(() => run({ patch() { throw Object.assign(new Error('private'), { status: 403 }); } }),
		{ code: 'DRAFT_PERMISSION', message: 'DRAFT_PERMISSION' });
});

test('manual draft repair pins Git identity, protects manual notes and emits only safe diagnostics', async (t) => {
	const root = fileURLToPath(new URL('../../../', import.meta.url));
	const cwd = await mkdtemp(join(tmpdir(), 'framekit-repair-'));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await mkdir(join(cwd, 'scripts/build'), { recursive: true });
	await mkdir(join(cwd, '.github/release'), { recursive: true });
	for (const file of ['scripts/format-release-notes.mjs', 'scripts/build/source-instructions.mjs', '.github/release/scope.mjs', '.github/release/ancestry.mjs']) {
		await copyFile(join(root, file), join(cwd, file));
	}
	await writeFile(join(cwd, 'git'), `#!/bin/sh
case "$*" in
  rev-parse*) echo "$EXPECTED_SHA" ;;
  show*package.json) echo '{"name":"@morshoto/framekit","version":"0.3.3"}' ;;
  show*plugin.json) echo '{"name":"framekit","version":"0.3.3"}' ;;
  *) touch unexpected; exit 2 ;;
esac
`, { mode: 0o755 });
	await writeFile(join(cwd, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = process.argv.find(arg => arg.startsWith('repos/mock/project/'))?.slice(19);
const sha = process.env.EXPECTED_SHA;
const draft = JSON.parse(fs.readFileSync('draft','utf8'));
if (process.argv.includes('PATCH') && path === 'releases/7') {
  if (process.env.DENIED) { console.error('HTTP 403 MOCK_SENSITIVE_DETAIL'); process.exit(1); }
  const patch = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.appendFileSync('writes', JSON.stringify(patch) + '\\n');
  fs.writeFileSync('draft', JSON.stringify({...draft,...patch}));
} else {
  const response = {
    'releases?per_page=100': [[draft]], 'releases/7': draft,
    'git/ref/tags/v0.3.3': { object:{type:'commit',sha} },
    ['compare/' + sha + '...main?per_page=1']: {merge_base_commit:{sha}}
  }[path];
  if (!response) { fs.writeFileSync('unexpected',''); process.exit(1); }
  console.log(JSON.stringify(response));
}
`, { mode: 0o755 });
	const { draft } = await fixture();
	const reset = (body: string) => writeFile(join(cwd, 'draft'), JSON.stringify({ ...draft, body }));
	const run = (changes = {}) => spawnSync(process.execPath,
		[join(root, '.github/release/bind-draft.mjs'), '--repair-draft'], {
			cwd, encoding: 'utf8', env: { PATH: cwd + ':' + process.env.PATH, GITHUB_REPOSITORY: 'mock/project',
				GITHUB_OUTPUT: 'outputs', RELEASE_TAG: tag, EXPECTED_SHA: sha, GITHUB_SHA: 'b'.repeat(40), ...changes },
		});
	await reset('manual\r\n' + raw);
	assert.match(run({ EXPECTED_SHA: '' }).stderr, /DRAFT_TARGET/);
	const denied = run({ DENIED: '1' });
	assert.match(denied.stderr, /DRAFT_PERMISSION/);
	assert.doesNotMatch(denied.stderr, /MOCK_SENSITIVE_DETAIL/);
	assert.equal(run().status, 0);
	assert.equal(await readFile(join(cwd, 'writes'), 'utf8'), JSON.stringify({ tag_name: tag }) + '\n');
	await reset(raw + '\n**Full Changelog**: https://github.com/mock/project/compare/v0.3.2...v0.3.3\n');
	const first = run();
	assert.equal(first.status, 0, first.stderr);
	assert.equal(run().status, 0);
	const current = JSON.parse(await readFile(join(cwd, 'draft'), 'utf8'));
	assert.match(current.body, /Framekit v0\.3\.3 ships the headless npm package only/);
	await reset(current.body.replace('headless npm package only', 'manually edited text'));
	assert.match(run().stderr, /DRAFT_NOTES/);
	assert.equal((await readFile(join(cwd, 'writes'), 'utf8')).trim().split('\n').length, 2);
	assert.match(await readFile(join(cwd, 'outputs'), 'utf8'), /draft=verified\nnotes=verified\nattempts=0\nfailure_code=\n/);
	await assert.rejects(readFile(join(cwd, 'unexpected')), { code: 'ENOENT' });
});
