import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateReleaseContract } from '../../../scripts/validate-release-contract.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const releaseConfigPath = resolve(repository, '.github/release.yml');

const expectedReleaseCategories = [
	{ title: 'New Features', labels: ['Type: New Feature'] },
	{ title: 'Bug Fixes', labels: ['Problem: Bug'] },
	{ title: 'Documentation', labels: ['Type: Document'] },
	{ title: 'Chores', labels: ['Type: Chore'] },
	{ title: 'Other changes', labels: ['*'] },
];

type ReleaseCategory = {
	title: string;
	labels: string[];
};

function parseReleaseCategories(config: string): ReleaseCategory[] {
	const categories: ReleaseCategory[] = [];
	let currentCategory: ReleaseCategory | undefined;

	for (const line of config.split(/\r?\n/)) {
		const title = line.match(
			/^\s*- title: (?:"([^"]+)"|'([^']+)'|(.+?))\s*$/,
		);
		if (title) {
			currentCategory = {
				title: title[1] ?? title[2] ?? title[3],
				labels: [],
			};
			categories.push(currentCategory);
			continue;
		}

		const label = line.match(/^\s*- (?:"([^"]+)"|'([^']+)'|(.+?))\s*$/);
		if (label && currentCategory) {
			currentCategory.labels.push(label[1] ?? label[2] ?? label[3]);
		}
	}

	return categories;
}

function parseExcludedLabels(config: string): string[] {
	const categoriesStart = config.search(/^\s*categories:\s*$/m);
	const exclusions =
		categoriesStart === -1 ? config : config.slice(0, categoriesStart);

	return exclusions
		.split(/\r?\n/)
		.map((line) =>
			line.match(/^\s*- (?:"([^"]+)"|'([^']+)'|(.+?))\s*$/),
		)
		.map((label) => label?.[1] ?? label?.[2] ?? label?.[3])
		.filter((label): label is string => label !== undefined);
}

function categorizeRelease(
	labels: string[],
	categories: ReleaseCategory[],
): string | undefined {
	return categories.find(
		(category) =>
			category.labels.includes('*') ||
			labels.some((label) => category.labels.includes(label)),
	)?.title;
}

const canonicalManifest = {
	name: '@morshoto/framekit',
	version: '0.1.1',
	private: false,
	repository: {
		type: 'git',
		url: 'https://github.com/morshoto/framekit.git',
	},
	publishConfig: {
		access: 'public',
	},
};

test('release preflight accepts the canonical package and matching tag', () => {
	assert.doesNotThrow(() =>
		validateReleaseContract({
			packageManifest: canonicalManifest,
			releaseTag: 'v0.1.1',
			githubRepository: 'morshoto/framekit',
		}),
	);
});

test('release preflight rejects a tag that differs from package version', () => {
	assert.throws(
		() =>
			validateReleaseContract({
				packageManifest: canonicalManifest,
				releaseTag: 'v0.1.2',
				githubRepository: 'morshoto/framekit',
			}),
		/version .* does not match release tag/i,
	);
});

test('release preflight rejects a package repository mismatch', () => {
	assert.throws(
		() =>
			validateReleaseContract({
				packageManifest: {
					...canonicalManifest,
					repository: {
						type: 'git',
						url: 'https://github.com/example/other-repo.git',
					},
				},
				releaseTag: 'v0.1.1',
				githubRepository: 'morshoto/framekit',
			}),
		/repository .* does not match/i,
	);
});

test('release preflight rejects a package that is not publicly publishable', () => {
	assert.throws(
		() =>
			validateReleaseContract({
				packageManifest: {
					...canonicalManifest,
					private: true,
					publishConfig: { access: 'restricted' },
				},
				releaseTag: 'v0.1.1',
				githubRepository: 'morshoto/framekit',
			}),
		/public/i,
	);
});

test('release preflight rejects a package build fingerprint from another commit', () => {
	assert.throws(
		() => validateReleaseContract({
			packageManifest: canonicalManifest,
			releaseTag: 'v0.1.1',
			githubRepository: 'morshoto/framekit',
			packageBuildIdentity: { schemaVersion: 1, version: '0.1.1', commit: 'a'.repeat(40) },
			candidateCommit: 'b'.repeat(40),
		}),
		/package build identity commit does not match the release tag commit/i,
	);
});

test('release preflight rejects a dirty source checkout', () => {
	assert.throws(
		() => validateReleaseContract({
			packageManifest: canonicalManifest,
			releaseTag: 'v0.1.1',
			githubRepository: 'morshoto/framekit',
			sourceClean: false,
		}),
		/release checkout contains uncommitted changes/i,
	);
});

test('release deployment starts only by dispatch from main', async () => {
	const workflow = await readFile(resolve(repository, '.github/workflows/release.yml'), 'utf8');
	const prepare = await readFile(resolve(repository, '.github/workflows/release-check.yml'), 'utf8');
	const { authorizeDispatch } = await import('../../../.github/release/target.mjs' as string);
	const trusted = 'refs/heads/main';
	const input = { mode: 'publish-npm', release_tag: 'v0.3.2', expected_sha: 'c'.repeat(40), caller_run_id: '12', confirm_publish: true, reason: 'Resume npm' };
	for (const mode of ['publish-npm', 'resume-release']) assert.equal(authorizeDispatch({ ...input, mode }, trusted), true);
	for (const invalid of [{ mode: 'preflight' }, { release_tag: '' }, { caller_run_id: '' }, { expected_sha: '' }, { reason: '' }, { confirm_publish: false }])
		assert.throws(() => authorizeDispatch({ ...input, ...invalid }, trusted), /RECOVERY_INVALID/);
	assert.throws(() => authorizeDispatch(input, 'refs/tags/v0.3.2'), /RECOVERY_INVALID/);
	assert.equal(authorizeDispatch({ ...input, mode: '', caller_run_id: '', release_tag: '', expected_sha: '' }, trusted), false);
	// GitHub omits optional blank inputs from the automatic tagpr dispatch.
	const automatic = { release_tag: input.release_tag, expected_sha: input.expected_sha, confirm_publish: true, reason: 'tagpr' };
	assert.equal(authorizeDispatch(automatic, trusted), false);
	assert.throws(() => authorizeDispatch({ ...automatic, caller_run_id: '12' }, trusted), /RECOVERY_INVALID_LINK/);
	assert.throws(() => authorizeDispatch({ ...automatic, mode: null }, trusted), /RECOVERY_INVALID/);
	// Resolve receives the complete typed workflow_dispatch inputs, including defaults.
	const regular = { ...automatic, mode: '', caller_run_id: '', attach_mcpb: false };
	for (const attach_mcpb of [false, true]) {
		assert.equal(authorizeDispatch({ ...regular, attach_mcpb }, trusted), false);
	}
	for (const mode of ['publish-npm', 'resume-release']) {
		assert.equal(authorizeDispatch({ ...input, mode, attach_mcpb: false }, trusted), true);
		assert.throws(() => authorizeDispatch({ ...input, mode, attach_mcpb: true }, trusted), /RECOVERY_INVALID_MCPB/);
	}
	for (const attach_mcpb of ['false', 'true', 1, null]) {
		assert.throws(() => authorizeDispatch({ ...regular, attach_mcpb }, trusted), /RECOVERY_INVALID_MCPB/);
	}
	assert.throws(() => authorizeDispatch({ ...regular, release_tag: '', attach_mcpb: true }, trusted), /RECOVERY_INVALID_MCPB/);
	assert.throws(() => authorizeDispatch({ ...regular, unknown: false }, trusted), /RECOVERY_INVALID_FIELDS/);
	assert.throws(() => authorizeDispatch({ ...regular, confirm_publish: false, attach_mcpb: true }, trusted), /RECOVERY_INVALID_CONFIRMATION/);
	const triggers = workflow.slice(0, workflow.indexOf('permissions:'));
	assert.match(triggers, /workflow_dispatch:/);
	assert.doesNotMatch(triggers, /^    (push|pull_request|release|repository_dispatch):/m);
	assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
	assert.match(prepare, /if: steps\.run-tagpr\.outputs\.tag != ''/);
	assert.match(prepare, /gh workflow run release\.yml --ref main -f release_tag=/);
	assert.match(workflow, /required: false/);
	assert.match(workflow, /group: release-\$\{\{ needs\.resolve\.outputs\.tag \}\}/);
});

test('checked Linux and native artifacts gate deployment in the same run', async () => {
	const workflow = await readFile(resolve(repository, '.github/workflows/release.yml'), 'utf8');
	assert.match(workflow, /build-native:[\s\S]*?needs: \[resolve, swift-release-gate\]/);
	assert.match(workflow, /deploy:[\s\S]*?needs: \[resolve, check-package, build-native, swift-release-gate, attest-archives\]/);
	assert.match(workflow, /check-package:[\s\S]*?needs: \[resolve, build-package\]/);
	assert.match(workflow, /scan_sha: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
	assert.match(workflow, /ref: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
	assert.match(workflow, /pnpm run test:headless/);
	assert.match(workflow, /pnpm run test:codex-plugin/);
	assert.match(workflow, /npm install .*candidate\.tgz/);
	assert.match(workflow, /npm publish .*candidate\.tgz/);
	assert.match(workflow, /name: Publish GitHub release[\s\S]*?artifacts\.mjs verify-tag[\s\S]*?gh api --method PATCH/);
	assert.match(workflow, /verify-provenance:[\s\S]*?needs: \[resolve, deploy\]/);
	assert.match(workflow, /FRAMEKIT_RELEASE_EVIDENCE_RUN_ID: \$\{\{ github\.run_id \}\}/);
	assert.doesNotMatch(workflow, /milestone-report:[\s\S]*?needs:.*check-package/);
});

test('native release checksum names the portable archive basename', async () => {
	const packaging = await readFile(
		resolve(repository, 'scripts/package-final-cut-release.sh'),
		'utf8',
	);
	assert.match(packaging, /cd "\$output_dir"/);
	assert.match(packaging, /shasum -a 256 "\$archive_name" > "\$archive_name\.sha256"/);
	assert.doesNotMatch(packaging, /shasum -a 256 "\$output_dir\/\$archive_name"/);
});

const publication = () => import('../../../.github/release/publication.mjs' as string);
const sha = 'a'.repeat(40);
const identity = { name: '@morshoto/framekit', version: '0.3.3', gitHead: sha, integrity: 'sha512-checked' };
const absent = { name: identity.name, 'dist-tags': { latest: '0.3.2' }, versions: { '0.3.2': { name: identity.name, version: '0.3.2' } } };
const record = { ...identity, dist: { integrity: identity.integrity, attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } };
const present = { ...absent, versions: { ...absent.versions, '0.3.3': record } };
function operations(reads: unknown[]) {
	const effects: string[] = [];
	return {
		effects, registry: async () => reads.shift(),
		lifecycle: async () => 'unconfigured', reserved: async () => false,
		reserve: async () => { effects.push('reserve'); },
		sleep: async () => { effects.push('wait'); },
		audit: async () => { effects.push('audit'); },
	};
}

test('release verification retries transient npm registry visibility', async () => {
	const { decide, verify } = await publication();
	const io = operations([absent, absent, absent, present]);
	assert.equal(await decide(identity, io, true), 'latest');
	assert.deepEqual(io.effects, ['wait', 'reserve']);
	await verify(identity, io);
	assert.deepEqual(io.effects, ['wait', 'reserve', 'wait', 'audit']);
	const concurrent = operations([absent, present, present]);
	assert.equal(await decide(identity, concurrent, true), '');
	await verify(identity, concurrent);
	assert.deepEqual(concurrent.effects, ['wait', 'audit']);
	const interrupted = { ...operations([absent]), reserved: async () => true };
	await assert.rejects(decide(identity, interrupted, true), /NPM_PENDING/);
	assert.deepEqual(interrupted.effects, []);
	const older = { ...identity, version: '0.3.2' };
	const newer = { ...present, 'dist-tags': { latest: '0.3.3' }, versions: { '0.3.3': record } };
	assert.equal(await decide(older, operations([newer, newer]), true), 'recovery-0.3.2');
	const denied = operations([absent, absent]);
	await assert.rejects(decide(identity, denied, false), /NPM_AUTHORIZATION/);
	await assert.rejects(decide(identity, denied, true, false), /NPM_AUTHORIZATION/);
	assert.deepEqual(denied.effects, []);
	const recovery = operations([absent, absent]);
	assert.equal(await decide(identity, recovery, true, true), 'latest');
	assert.deepEqual(recovery.effects, ['wait', 'reserve']);
	assert.equal(await decide(identity, operations([present]), true, false), '');
	const ambiguous = { ...operations([absent, absent]), reserve: async () => { throw new Error('timeout'); } };
	await assert.rejects(decide(identity, ambiguous, true), /timeout/);
	assert.deepEqual(ambiguous.effects, ['wait']);
});

test('release verification allows npm validation time to complete', async () => {
	const { verify, attempts, delay } = await publication();
	assert.equal(attempts, 17);
	assert.equal(delay, 60_000);
	const io = operations(Array(attempts).fill(absent));
	await assert.rejects(verify(identity, io), /NPM_PENDING/);
	assert.deepEqual(io.effects, Array(16).fill('wait'));
});

test('release verification treats authenticated npm validation as pending', async () => {
	const { decide, verify } = await publication();
	const io = { ...operations([absent]), lifecycle: async () => 'validating' };
	await assert.rejects(decide(identity, io, true), /NPM_PENDING/);
	assert.deepEqual(io.effects, []);
	for (const changed of [{ name: 'wrong' }, { gitHead: 'b'.repeat(40) }, { version: '0.3.4' }, { dist: { ...record.dist, integrity: 'conflict' } }, { dist: { integrity: identity.integrity } }]) {
		const conflict = operations([{ ...present, versions: { ...present.versions, '0.3.3': { ...record, ...changed } } }]);
		await assert.rejects(decide(identity, conflict, true), /NPM_(IDENTITY|INTEGRITY|PROVENANCE)/);
		assert.deepEqual(conflict.effects, []);
	}
	const existing = operations([present, present]);
	assert.equal(await decide(identity, existing, true), '');
	await verify(identity, existing);
	assert.deepEqual(existing.effects, ['audit']);
	await assert.rejects(verify(identity, { ...operations([present]), audit: async () => { throw Error('invalid signature'); } }), /NPM_PROVENANCE/);
});

test('release lifecycle status requests have a bounded timeout', async () => {
	const { jsonRequest } = await publication();
	for (const status of [401, 403, 404, 429, 500, 503]) {
		await assert.rejects(jsonRequest('https://example.invalid', '', async (_: string, options: RequestInit) => {
			assert.ok(options.signal);
			assert.equal(options.redirect, 'error');
			return new Response('{}', { status });
		}), /NPM_REGISTRY/);
	}
	await assert.rejects(jsonRequest('https://example.invalid', '', async () => { throw new Error('private'); }), /^Error: NPM_REGISTRY$/);
});

test('release lifecycle rejects malformed responses and permits explicit registry fallback', async () => {
	const { decide, verify } = await publication();
	const io = { ...operations([absent]), lifecycle: async () => undefined };
	await assert.rejects(decide(identity, io, true), /NPM_LIFECYCLE/);
	assert.deepEqual(io.effects, []);
	for (const status of [undefined, 'rejected', 'pending', 'validating', 'absent', 'unknown']) {
		const io = { ...operations(Array(17).fill(present)), lifecycle: async () => status };
		await assert.rejects(decide(identity, io, true), /NPM_(LIFECYCLE|PENDING)/);
		await assert.rejects(verify(identity, io), /NPM_(LIFECYCLE|PENDING)/);
		assert.ok(io.effects.every(effect => effect === 'wait'));
	}
	await verify(identity, { ...operations([present]), lifecycle: async () => 'published' });
	for (const broken of [undefined, {}, { ...absent, versions: {} }, { ...absent, 'dist-tags': {} }, { ...absent, versions: { ...absent.versions, '0.3.3': null } }]) {
		const invalid = operations([broken]);
		await assert.rejects(decide(identity, invalid, true), /NPM_/);
		assert.deepEqual(invalid.effects, []);
	}
});

test('release workflow validates the built MCP server version before publishing', async () => {
	const workflow = await readFile(
		resolve(repository, '.github/workflows/release.yml'),
		'utf8',
	);
	const build = workflow.indexOf('pnpm run build:package');
	const validation = workflow.indexOf(
		'node scripts/validate-mcp-server-version.mjs',
	);
	const publication = workflow.indexOf('npm publish');

	assert.notEqual(
		build,
		-1,
		'release workflow must build the package before MCP validation',
	);
	assert.notEqual(
		validation,
		-1,
		'release workflow must validate MCP server provenance',
	);
	assert.ok(build < validation, 'MCP validation must inspect the built package');
	assert.ok(validation < publication, 'MCP validation must run before npm publish');

	const documentation = await readFile(
		resolve(repository, 'docs/release.md'),
		'utf8',
	);
	assert.match(
		documentation,
		/node scripts\/validate-mcp-server-version\.mjs/,
	);
});

test('release documentation provides the exact npm trust command', async () => {
	const documentation = await readFile(
		resolve(repository, 'docs/release.md'),
		'utf8',
	);
	assert.match(documentation, /npm trust github @morshoto\/framekit/);
	assert.match(documentation, /--repo\s+morshoto\/framekit/);
	assert.match(documentation, /--file\s+release\.yml/);
	assert.match(documentation, /--allow-publish/);
	assert.match(documentation, /--yes/);
});

test('release documentation explains npm lifecycle verification fallback', async () => {
	const documentation = await readFile(
		resolve(repository, 'docs/release.md'),
		'utf8',
	);

	assert.match(documentation, /NPM_LIFECYCLE_TOKEN/);
	assert.match(documentation, /validating/i);
	assert.match(documentation, /public registry/i);
	assert.match(documentation, /16\s+minutes/i);
});

test('release documentation describes all three operator actions', async () => {
	const documentation = await readFile(resolve(repository, 'docs/release.md'), 'utf8');
	assert.match(documentation, /merge the tagpr release PR/i);
	assert.match(documentation, /Re-run failed jobs/);
	assert.match(documentation, /Resume pending release/);
	assert.match(documentation, /verify-release-provenance/);
});

test('release notes classify representative v0.1.7 changes by label', async () => {
	const config = await readFile(releaseConfigPath, 'utf8');
	const categories = parseReleaseCategories(config);

	assert.deepEqual(categories, expectedReleaseCategories);

	const representativeChanges = [
		{
			pullRequest: 220,
			labels: ['Type: New Feature'],
			category: 'New Features',
		},
		{
			pullRequest: 228,
			labels: ['Problem: Bug'],
			category: 'Bug Fixes',
		},
		{
			pullRequest: 226,
			labels: ['Type: Document'],
			category: 'Documentation',
		},
		{
			pullRequest: 247,
			labels: ['Type: Chore'],
			category: 'Chores',
		},
	];

	for (const change of representativeChanges) {
		assert.equal(
			categorizeRelease(change.labels, categories),
			change.category,
			`PR #${change.pullRequest} should use its label category`,
		);
	}
});

test('release notes continue excluding Tag PRs', async () => {
	const config = await readFile(releaseConfigPath, 'utf8');

	assert.deepEqual(parseExcludedLabels(config), ['tagpr']);
});

test('recovery selects exactly one reachable stable draft', async () => {
	const { selectRelease } = await import('../../../.github/release/target.mjs' as string);
	const draft = { id: 1, name: 'v1.0.0', tag_name: '', draft: true };
	const other = { id: 2, name: 'v1.1.0', tag_name: 'v1.1.0', draft: true };
	const tags = new Map([['v1.0.0', 'a'.repeat(40)], ['v1.1.0', 'b'.repeat(40)]]);
	const resolveTag = (tag: string) => tags.get(tag);
	assert.deepEqual(selectRelease([draft, { ...other, draft: false }], '', resolveTag), {
		id: 1, tag: 'v1.0.0', sha: 'a'.repeat(40),
	});
	assert.throws(() => selectRelease([], '', resolveTag), /no eligible pending drafts/i);
	assert.throws(() => selectRelease([draft, other], '', resolveTag), /multiple eligible pending drafts.*v1\.0\.0.*v1\.1\.0/i);
	assert.throws(() => selectRelease([other], '', () => undefined), /no eligible pending drafts/i);
	assert.throws(() => selectRelease([{ ...draft, tag_name: 'v2.0.0' }], '', resolveTag), /no eligible pending drafts/i);
	assert.equal(selectRelease([draft, other], 'v1.1.0', resolveTag).id, 2);
	assert.equal(selectRelease([{ ...other, draft: false }], 'v1.1.0', resolveTag).id, 2);
});

test('deployment retries reuse matching npm bytes and reject a conflicting version', async () => {
	const { verifyRegistryIntegrity } = await import('../../../.github/release/artifacts.mjs' as string);
	assert.equal(verifyRegistryIntegrity(undefined, 'sha512-expected', '@morshoto/framekit@1.0.0'), false);
	assert.equal(verifyRegistryIntegrity('sha512-expected', 'sha512-expected', '@morshoto/framekit@1.0.0'), true);
	assert.throws(() => verifyRegistryIntegrity('sha512-conflict', 'sha512-expected', '@morshoto/framekit@1.0.0'), /framekit@1\.0\.0.*integrity mismatch/i);
});

test('deployment retries attach only missing native assets and reject conflicts', async () => {
	const { missingNativeAssets } = await import('../../../.github/release/artifacts.mjs' as string);
	const archive = 'FramekitFinalCutWorkflow-1.0.0.zip';
	const checksum = archive + '.sha256';
	const checked = { [archive]: 'archive-digest', [checksum]: 'checksum-digest' };
	assert.deepEqual(missingNativeAssets(checked, {}), [archive, checksum]);
	assert.deepEqual(missingNativeAssets(checked, { [archive]: 'archive-digest' }), [checksum]);
	assert.deepEqual(missingNativeAssets(checked, checked), []);
	assert.throws(() => missingNativeAssets(checked, { [archive]: 'different' }), /zip.*mismatch/);
	assert.throws(() => missingNativeAssets(checked, { ...checked, [checksum]: 'different' }), /sha256.*mismatch/);
});

test('native archive validation accepts the configured certificate fingerprint or name', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'framekit-codesign-fixture-'));
	try {
		await writeFile(join(directory, 'ditto'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
		await writeFile(join(directory, 'codesign'), `#!/bin/sh
case "$2" in
  -R=*) printf '%s\n' "$2"; exit 42 ;;
esac
`, { mode: 0o755 });
		const certificateHash = 'A1'.repeat(20);
		const certificateName = 'Developer ID Application: Release Owner (EXAMPLE123)';
		for (const [identity, expected] of [
			[certificateHash, `certificate leaf = H"${certificateHash}"`],
			[certificateName, `certificate leaf[subject.CN] = "${certificateName}"`],
		]) {
			const verification = spawnSync('bash', [
				resolve(repository, '.github/release/check-native.sh'), 'fixture.zip', '1.0.0',
				'a'.repeat(40), identity,
			], { encoding: 'utf8', env: { ...process.env, PATH: `${directory}:${process.env.PATH}` } });
			assert.equal(verification.status, 42);
			assert.ok(verification.stdout.includes(expected), verification.stdout);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('stable releases default to artifact-only and reject scope escalation', async () => {
	const { releaseScope, checkPolicy, verificationScope, artifactNotesFor } = await import('../../../.github/release/scope.mjs' as string);
	const sha = 'a'.repeat(40);
	for (const version of ['0.3.2', '0.3.3', '0.3.4', '0.3.5', '0.3.10', '0.4.0', '0.10.0', '1.0.0']) {
		const tag = 'v' + version;
		assert.equal(releaseScope(tag, sha, version), 'artifact-only');
		assert.equal(verificationScope(tag), 'artifact-only');
		assert.equal(artifactNotesFor(tag).includes('dist-package/SOURCE.txt'), !['0.3.2', '0.3.3', '0.3.4'].includes(version));
		assert.ok(artifactNotesFor(tag).startsWith('Framekit ' + tag + ' ships the headless npm package only.'));
		for (const scope of ['', 'full', 'unknown']) assert.throws(() => releaseScope(tag, sha, version, scope));
		for (const invalid of ['', '0'.repeat(40), sha.slice(1), 'z'.repeat(40), [sha]]) {
			assert.throws(() => releaseScope(tag, invalid, version));
		}
	}
	for (const version of ['0.2.99', '0.3.1', '0.3.5-rc.1', '1.0.0+build', '01.0.0', '0.03.5', '0.3.05', '1.2', '1.2.3.4', '9007199254740992.0.0']) {
		assert.throws(() => releaseScope('v' + version, sha, version));
		assert.equal(verificationScope('v' + version), undefined);
	}
	assert.throws(() => releaseScope('v0.3.3', sha, '0.3.2'));
	assert.throws(() => releaseScope('v0.1.6', sha, '0.1.6'));
	assert.equal(verificationScope('v0.1.6'), 'full');
	// Exercise full without granting any historical version a fresh deployment.
	const historical = { tag: 'v0.3.1', scope: 'full' };
	assert.equal(checkPolicy(historical, 'v0.3.1'), 'full');
	assert.throws(() => checkPolicy(historical, 'v0.3.3'));
	assert.throws(() => checkPolicy({ ...historical, scope: 'unknown' }, 'v0.3.1'));
});

test('a reviewed native exception applies only to its exact stable tag', async () => {
	const { policyFor, checkPolicy } = await import('../../../.github/release/scope.mjs' as string);
	const native = { tag: 'v1.0.0', scope: 'full' };
	assert.equal(checkPolicy(policyFor(native.tag, [native]), native.tag), 'full');
	assert.throws(() => checkPolicy(policyFor(native.tag, [native]), native.tag, 'artifact-only'));
	assert.equal(policyFor('v1.0.1', [native]).scope, 'artifact-only');
	assert.throws(() => policyFor(native.tag, [native, native]));
	const invalid = { ...native, scope: 'unknown' };
	assert.throws(() => checkPolicy(policyFor(native.tag, [invalid]), native.tag));
});

test('artifact-only publication and retries require accurate notes and zero attachments', async () => {
	const { assertArtifactRelease: validate, artifactNotesFor } = await import('../../../.github/release/scope.mjs' as string);
	const artifactNotes = artifactNotesFor('v0.3.2');
	const assertArtifactRelease = (release: unknown, requirePublic: boolean) => validate(release, requirePublic, 'v0.3.2');
	const body = '<!-- Release notes generated -->\n\n<!-- Framekit formatted release notes -->\n\n## Summary\n\n' + artifactNotes + '\n\n## Changelog\n';
	const draft = { tag_name: 'v0.3.2', draft: true, prerelease: false, assets: [], body };
	for (const bad of ['<!--\n' + artifactNotes + '\n-->', body + '## Summary\nNative included', body.replace(artifactNotes, 'Native included') + artifactNotes]) {
		assert.throws(() => assertArtifactRelease({ ...draft, body: bad }, false));
	}
	const { assertPackageFiles } = await import('../../../.github/release/scope.mjs' as string);
	const files = ['package/package.json', 'package/bin/framekit.mjs', 'package/dist-package/apps/mcp-server/src/main.js'];
	assertPackageFiles(files);
	for (const bad of ['old.zip', 'old.zip.sha256', 'Framekit.app/Contents/MacOS/Framekit', '../outside.js']) {
		assert.throws(() => assertPackageFiles([...files, 'package/dist-package/' + bad]));
	}
	assertArtifactRelease(draft, false);
	for (const ref of ['main', 'a'.repeat(40)]) {
		assertArtifactRelease({ ...draft, body: body.replace('generated -->', 'generated using configuration in .github/release.yml at ' + ref + ' -->') }, false);
	}
	assertArtifactRelease({ ...draft, draft: false }, true);
	const { checkPublicationState } = await import('../../../.github/release/scope.mjs' as string);
	checkPublicationState(draft, 'false');
	checkPublicationState(draft, 'true');
	checkPublicationState({ ...draft, draft: false }, 'true');
	assert.throws(() => checkPublicationState({ ...draft, draft: false }, 'false'));
	assert.throws(() => checkPublicationState(draft, undefined));
	assert.throws(() => assertArtifactRelease(draft, true));
	for (const change of [{ tag_name: 'v0.3.3' }, { body: '' }, { prerelease: true }, { assets: undefined },
		{ assets: [{ name: 'FramekitFinalCutWorkflow-0.3.2.zip' }] }, { assets: [{ name: 'old.zip.sha256' }] }]) {
		assert.throws(() => assertArtifactRelease({ ...draft, ...change }, false));
	}
});

test('artifact notes replace stale generated scope exactly once and preserve the changelog', async () => {
	const { artifactNotesFor, assertArtifactRelease } = await import('../../../.github/release/scope.mjs' as string);
	const artifactNotes = artifactNotesFor('v0.3.3');
	const format = (input: string) => {
		const result = spawnSync(process.execPath, ['scripts/format-release-notes.mjs'], {
			cwd: repository, env: { RELEASE_VERSION: 'v0.3.3' }, input, encoding: 'utf8',
		});
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const source = "<!-- Release notes generated -->\n## What's Changed\n* fix: example by @user in https://github.com/example/repo/pull/1\n\n**Full Changelog**: https://github.com/example/repo/compare/v0.3.2...v0.3.3\n";
	const result = format(source);
	assert.equal(result.split(artifactNotes).length, 2);
	assert.match(result, /## Changelog[\s\S]*\[#1\]/);
	assert.equal(format(result.replace(artifactNotes, 'Stale summary')), result);
	assert.equal(format(result), result);
	const release = { tag_name: 'v0.3.3', draft: false, prerelease: false, assets: [], body: result };
	assertArtifactRelease(release, true, 'v0.3.3');
	assert.throws(() => assertArtifactRelease(release, true, 'v0.3.2'));
	for (const name of ['FramekitFinalCutWorkflow-0.3.3.zip', 'FramekitFinalCutWorkflow-0.3.3.zip.sha256']) {
		assert.throws(() => assertArtifactRelease({ ...release, assets: [{ name }] }, true, 'v0.3.3'));
	}
});

test('artifact deploy still requires Swift policy, checked package and explicit native exclusion', async () => {
	const workflow = await readFile(resolve(repository, '.github/workflows/release.yml'), 'utf8');
	const verifier = await readFile(resolve(repository, 'scripts/verify-release-provenance.ts'), 'utf8');
	assert.ok(verifier.includes('["rev-parse", "--verify", `refs/tags/${releaseTag}^{commit}`]'));
	assert.match(workflow, /ALLOW_ABSENCE: \$\{\{ steps\.asset-check\.outputs\.allow_absence \}\}/);
	assert.match(workflow, /group: framekit-npm-deployments\s+queue: max/);
	assert.match(workflow, /if: steps.plan.outputs.dist_tag != ''/);
	assert.equal(workflow.match(/npm publish --access public/g)?.length, 1);
	assert.match(workflow, /--provenance --fetch-retries=0 --tag "\$DIST_TAG"/);
	assert.match(workflow, /name: Publish GitHub release\s+if: inputs.mode != 'publish-npm'/);
	assert.match(workflow, /name: Attach checked native assets to draft\s+if: .*inputs.mode != 'publish-npm'/);
	assert.match(workflow, /build-native:\s+name: Package signed native assets\s+if: needs.resolve.outputs.scope == 'full'/);
	const deploy = workflow.slice(workflow.indexOf('    deploy:'), workflow.indexOf('    verify-provenance:'));
	for (const job of ['resolve', 'check-package', 'swift-release-gate']) assert.ok(deploy.includes("needs." + job + ".result == 'success'"));
	assert.ok(deploy.includes("needs.resolve.outputs.scope == 'artifact-only' && needs.build-native.result == 'skipped'"));
	assert.ok(deploy.includes("needs.resolve.outputs.scope == 'full' && needs.build-native.result == 'success'"));
	assert.equal(deploy.match(/if: needs.resolve.outputs.scope == 'full'/g)?.length, 3);
	const preflight = deploy.indexOf('run: node ../.github/release/scope.mjs candidate');
	assert.ok(preflight > 0 && preflight < deploy.indexOf('npm publish --access public'));
	assert.match(deploy, /scope.mjs public/);
});

test('preparation binds only a unique empty tagpr draft to an existing reachable release commit', async () => {
	const { selectRelease } = await import('../../../.github/release/target.mjs' as string);
	const { bindDraft } = await import('../../../.github/release/bind-draft.mjs' as string);
	const sha = '96ea66102fa659ad06e966489084172dea3aa5b8';
	const tag = 'v0.3.2';
	const draft = { id: 42, tag_name: 'untagged-9cf8399e5b27b2efd8a4', name: tag,
		target_commitish: sha, draft: true, prerelease: false, assets: [], body: 'manual' };
	assert.throws(() => selectRelease([draft], tag, () => sha), /No release/);
	const patches: unknown[] = [];
	let current = draft;
	const io = {
		list: () => [current], read: () => current, reachableTag: () => sha,
		patch: (id: number, patch: Partial<typeof draft>) => {
			patches.push([id, patch]);
			current = { ...current, ...patch };
		},
	};
	const run = (overrides = {}) => bindDraft(tag, sha, '0.3.2', { ...io, ...overrides });
	for (const change of [{ name: 'v0.3.1' }, { tag_name: 'v0.3.1' }, { draft: false },
		{ prerelease: true }, { assets: [{}] }, { assets: undefined }, { target_commitish: 'main' },
		{ target_commitish: '0'.repeat(40) }, { tag_name: 'untagged-not-a-hash' }]) {
		assert.throws(() => run({ list: () => [{ ...draft, ...change }] }));
	}
	for (const conflict of [{ ...draft, id: 43 }, { ...draft, id: 43, name: 'other', tag_name: tag, draft: false }]) {
		assert.throws(() => run({ list: () => [draft, conflict] }));
	}
	assert.throws(() => run({ reachableTag: () => undefined }));
	assert.throws(() => run({ reachableTag: () => '0'.repeat(40) }));
	assert.throws(() => run({ read: () => ({ ...draft, draft: false }) }));
	assert.throws(() => bindDraft(tag, sha, '0.3.3', io));
	assert.deepEqual(patches, []);
	assert.throws(() => run({ patch: () => {} }));
	assert.equal(run().id, 42);
	assert.equal(run().id, 42);
	assert.deepEqual(patches, [[42, { tag_name: tag }]]);
	assert.deepEqual(selectRelease([current], tag, () => sha), { id: 42, tag, sha });
	assert.equal(current.body, 'manual');
	const snapshot = { ...draft };
	current = draft;
	assert.throws(() => run({ prepare: () => {
		current = { ...draft, tag_name: 'untagged-1234567890abcdef1234' };
		return 'formatted';
	} }), /changed/);
	assert.equal(patches.length, 1);
	current = snapshot;
	assert.throws(() => run({ prepare: () => { throw new Error('format failed'); } }), /format failed/);
	assert.equal(patches.length, 1);
	assert.equal(run({ prepare: () => 'formatted' }).body, 'formatted');
	assert.deepEqual(patches[1], [42, { tag_name: tag, body: 'formatted' }]);
	const workflow = await readFile(resolve(repository, '.github/workflows/release-check.yml'), 'utf8');
	assert.match(workflow, /node \.github\/release\/bind-draft\.mjs[\s\S]+Dispatch release deployment/);
});

test('draft binding CLI checks remote tag identity and ancestry before its only PATCH', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'framekit-draft-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, 'package.json'), '{"version":"0.3.3"}');
	await writeFile(join(directory, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const path = args.find(arg => arg.startsWith('repos/mock/project/'))?.slice(19);
const sha = process.env.GITHUB_SHA;
const draft = { id: 1, name: 'v0.3.3', draft: true, prerelease: false, assets: [],
  tag_name: fs.existsSync('writes') ? 'v0.3.3' : 'untagged-9cf8399e5b27b2efd8a4', target_commitish: sha };
if (args.includes('PATCH')) fs.appendFileSync('writes', JSON.stringify([args, JSON.parse(fs.readFileSync(0, 'utf8'))]));
const responses = {
  'releases?per_page=100': [[draft]],
  'releases/1': draft,
  'git/ref/tags/v0.3.3': { object: { type: 'tag', sha: 'b'.repeat(40) } },
  ['git/tags/' + 'b'.repeat(40)]: { object: { type: 'commit', sha: process.env.BAD_TAG || sha } },
  ['compare/' + sha + '...main?per_page=1']: { merge_base_commit: { sha: process.env.BAD_BASE || sha } }
};
if (!responses[path]) throw Error(path);
console.log(JSON.stringify(responses[path]));
`, { mode: 0o755 });
	const run = (changes = {}) => spawnSync(process.execPath, [join(repository, '.github/release/bind-draft.mjs')], {
		cwd: directory, encoding: 'utf8', env: { PATH: directory + ':' + process.env.PATH,
			GITHUB_REPOSITORY: 'mock/project', GITHUB_SHA: 'a'.repeat(40), RELEASE_TAG: 'v0.3.3', ...changes },
	});
	for (const change of [{ BAD_TAG: 'c'.repeat(40) }, { BAD_BASE: 'd'.repeat(40) }]) {
		assert.match(run(change).stderr, /does not resolve to the expected commit/);
		await assert.rejects(readFile(join(directory, 'writes')), { code: 'ENOENT' });
	}
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Verified draft 1 for v0\.3\.3/);
	assert.deepEqual(JSON.parse(await readFile(join(directory, 'writes'), 'utf8')),
		[['api', 'repos/mock/project/releases/1', '--method', 'PATCH', '--input', '-', '--silent'], { tag_name: 'v0.3.3' }]);
});

test('preparation checks the actual tagpr plan before tag creation', async () => {
	const workflow = await readFile(resolve(repository, '.github/workflows/release-check.yml'), 'utf8');
	assert.match(workflow, /mode: plan[\s\S]*TAGPR_PLAN: \$\{\{ steps.plan-tagpr.outputs.plan \}\}[\s\S]*scope\.mjs plan[\s\S]*mode: apply\s+plan: \$\{\{ steps.plan-tagpr.outputs.plan \}\}/);
	assert.equal(workflow.match(/uses: Songmu\/tagpr@/g)?.length, 2);
	assert.equal(workflow.match(/if: steps.plan-tagpr.outputs.plan != ''/g)?.length, 2);
});

test('offline release checks bind the plan, target, package and public readback to the same candidate', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'framekit-scope-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const sha = 'c'.repeat(40);
	const tag = 'v0.3.3';
	const manifest = { name: '@morshoto/framekit', version: '0.3.3', gitHead: sha };
	const { artifactNotesFor } = await import('../../../.github/release/scope.mjs' as string);
	const release = { id: 7, tag_name: tag, target_commitish: sha, draft: true, prerelease: false, assets: [],
		body: '<!-- Framekit formatted release notes -->\n\n## Summary\n\n' + artifactNotesFor(tag) + '\n\n## Changelog\n' };
	await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
	await writeFile(join(directory, 'git'), `#!/bin/sh
case "$*" in
  rev-parse*) echo "$GITHUB_SHA" ;;
  ls-tree*manifest.json) exit 0 ;;
  merge-base*) exit 0 ;;
  show*package.json) cat package.json ;;
  show*plugin.json) echo '{"name":"framekit","version":"0.3.3"}' ;;
  *) touch unexpected; exit 9 ;;
esac
`, { mode: 0o755 });
	await writeFile(join(directory, 'gh'), `#!/bin/sh
case "$*" in
  "api --paginate --slurp repos/mock/project/releases?per_page=100") printf "%s" "[[$RELEASE]]" ;;
  "api repos/mock/project/releases/7") printf "%s" "$RELEASE" ;;
  *) touch unexpected; exit 9 ;;
esac
`, { mode: 0o755 });
	const run = (script: string, args: string[], env = {}) => spawnSync(process.execPath,
		[join(repository, '.github/release', script + '.mjs'), ...args], {
			cwd: directory, encoding: 'utf8',
			env: { PATH: directory + ':' + process.env.PATH, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'mock/project',
				GITHUB_REF: 'refs/heads/main', DISPATCH_INPUTS: JSON.stringify({ mode: '', release_tag: '', caller_run_id: '', expected_sha: '', confirm_publish: true, reason: 'resume' }),
				GITHUB_OUTPUT: 'output', GITHUB_STEP_SUMMARY: 'summary', RELEASE: JSON.stringify(release),
				RELEASE_ID: '7', RELEASE_TAG: tag, RELEASE_SHA: sha, RELEASE_SCOPE: 'artifact-only',
				TAGPR_PLAN: JSON.stringify({ tag, commit_sha: sha }), ...env },
		});
	const plan = run('scope', ['plan'], { GITHUB_OUTPUT: 'scope-output' });
	assert.equal(await readFile(join(directory, 'scope-output'), 'utf8'), 'scope=artifact-only\n');
	assert.equal(plan.status, 0, plan.stderr);
	assert.match(plan.stdout, /v0\.3\.3 [c]{40} artifact-only/);
	for (const change of [{ tag: 'v0.3.4' }, { tag: 'v0.3.2' }, { commit_sha: 'b'.repeat(40) }]) {
		assert.notEqual(run('scope', ['plan'], { TAGPR_PLAN: JSON.stringify({ tag, commit_sha: sha, ...change }) }).status, 0);
	}
	assert.equal(run('scope', ['inspect', tag, sha]).status, 0);
	assert.match(run('scope', ['--help']).stdout, /inspect/);
	for (const change of [{ target_commitish: 'b'.repeat(40) }, { assets: [{ name: 'old.zip' }] }, { body: '' }]) {
		assert.notEqual(run('target', [], { RELEASE: JSON.stringify({ ...release, ...change }) }).status, 0);
	}
	await assert.rejects(readFile(join(directory, 'output')), { code: 'ENOENT' });
	const target = run('target', []);
	assert.equal(target.status, 0, target.stderr);
	assert.equal(await readFile(join(directory, 'output'), 'utf8'), 'draft=VERIFIED\nnotes=VERIFIED\nrecovery=false\nscope=artifact-only\nid=7\ntag=' + tag + '\nsha=' + sha + '\n');

	const files = ['package/package.json', 'package/bin/framekit.mjs',
		'package/dist-package/apps/mcp-server/src/main.js', 'package/dist-package/apps/mcp-server/src/build-identity.json'];
	for (const file of files) {
		await mkdir(dirname(join(directory, file)), { recursive: true });
		await writeFile(join(directory, file), '');
	}
	const pack = async (gitHead: string) => {
		await writeFile(join(directory, files[0]), JSON.stringify({ ...manifest, gitHead }));
		await writeFile(join(directory, files[3]), JSON.stringify({ schemaVersion: 1, version: '0.3.3', commit: sha }));
		assert.equal(spawnSync('tar', ['-czf', 'candidate.tgz', ...files], { cwd: directory }).status, 0);
	};
	const check = (env = {}) => run('scope', ['package', 'candidate.tgz'], { NPM_PUBLISHED: 'false', ...env });
	await pack('d'.repeat(40));
	assert.notEqual(check().status, 0);
	await pack(sha);
	assert.equal(check().status, 0);
	assert.equal(check({ NPM_PUBLISHED: 'true' }).status, 0);
	const published = JSON.stringify({ ...release, draft: false });
	assert.notEqual(check({ RELEASE: published }).status, 0);
	assert.equal(check({ RELEASE: published, NPM_PUBLISHED: 'true' }).status, 0);
	for (const [draft, recovery, expected] of [[false, false, false], [false, true, true], [true, false, true]]) {
		const env = { RELEASE: draft ? JSON.stringify(release) : published, AUTHORIZED_RECOVERY: String(recovery), GITHUB_OUTPUT: 'scope-result' };
		await writeFile(join(directory, 'scope-result'), '');
		assert.equal(run('scope', ['candidate', 'candidate.tgz'], env).status, 0);
		assert.equal(await readFile(join(directory, 'scope-result'), 'utf8'), 'assets=NOT_REQUIRED\nallow_absence=' + expected + '\n');
	}
	assert.notEqual(run('scope', ['public']).status, 0);
	assert.equal(run('scope', ['public'], { RELEASE: published }).status, 0);
	for (const env of [{ RELEASE_SCOPE: 'full' }, { RELEASE_SCOPE: 'unknown' }, { NPM_PUBLISHED: '' },
		{ RELEASE_SHA: 'e'.repeat(40) }, { RELEASE: JSON.stringify({ ...release, id: 9 }) },
		{ RELEASE: JSON.stringify({ ...release, assets: [{ name: 'old.zip.sha256' }] }) }]) {
		assert.notEqual(check(env).status, 0);
	}
	for (const action of ['prepare', 'attach', 'public']) {
		assert.match(run('artifacts', [action, '.', '.'], { RELEASE_SCOPE: 'full' }).stderr, /Conflicting release scope/);
	}
	await assert.rejects(readFile(join(directory, 'unexpected')), { code: 'ENOENT' });
	// Run the workflow's one write command with a private fake executable and no
	// registry access. Model a lost response, then a brand new run on the same SHA.
	const digest = 'sha512-' + (await import('node:crypto')).createHash('sha512').update(await readFile(join(directory, 'candidate.tgz'))).digest('base64');
	await writeFile(join(directory, 'registry.mjs'), `
		globalThis.fetch = async url => {
			if (url !== 'https://registry.npmjs.org/@morshoto%2Fframekit') throw Error('Unexpected endpoint');
			const doc = ${JSON.stringify(absent)};
			if (process.env.VISIBLE) doc.versions['0.3.3'] = ${JSON.stringify({ ...record, gitHead: sha, dist: { ...record.dist, integrity: digest } })};
			return new Response(JSON.stringify(doc));
		};
	`);
	await writeFile(join(directory, 'gh'), `#!/bin/sh
case "$*" in
  "api --paginate --slurp repos/mock/project/commits/${sha}/statuses?per_page=100")
    if [ -f reserved ]; then echo '[[{"context":"framekit/npm/v0.3.3"}]]'; else echo '[[]]'; fi ;;
  "api --method POST repos/mock/project/statuses/${sha} "*)
    echo reserved >> reserved; echo '{"id":1,"context":"framekit/npm/v0.3.3"}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
	await writeFile(join(directory, 'npm'), `#!/bin/sh
case "$*" in
  "publish --access public --provenance --fetch-retries=0 --tag latest $RUNNER_TEMP/npm/candidate.tgz") echo called >> writes; exit 1 ;;
  "install --ignore-scripts --no-audit --no-fund --prefer-online") echo '${JSON.stringify({ packages: { 'node_modules/@morshoto/framekit': { integrity: digest } } })}' >package-lock.json ;;
  "audit signatures") exit 0 ;;
  *) exit 8 ;;
esac
`, { mode: 0o755 });
	const publicationRun = (mode: string, extra = {}) => run('publication', [mode, 'candidate.tgz'], {
		NODE_OPTIONS: '--import=' + new URL('registry.mjs', 'file://' + directory + '/').href,
		CONFIRM_PUBLISH: 'true', ALLOW_ABSENCE: 'true', GITHUB_OUTPUT: 'journal', ...extra,
	});
	const dispatch = publicationRun('plan');
	assert.equal(dispatch.status, 0, dispatch.stderr);
	assert.match(await readFile(join(directory, 'journal'), 'utf8'), /dist_tag=latest/);
	const workflow = await readFile(join(repository, '.github/workflows/release.yml'), 'utf8');
	const command = workflow.match(/^ +npm publish --access public .*$/m)![0];
	const write = spawnSync('/bin/bash', ['-c', command], { cwd: directory,
		env: { PATH: directory, RUNNER_TEMP: directory, DIST_TAG: 'latest' } });
	assert.equal(write.status, 0);
	assert.equal(publicationRun('plan').status, 1);
	assert.match(await readFile(join(directory, 'journal'), 'utf8'), /failure_code=NPM_PENDING/);
	assert.equal(publicationRun('plan', { VISIBLE: 'true' }).status, 0);
	assert.equal(publicationRun('verify', { VISIBLE: 'true' }).status, 0);
	assert.match(await readFile(join(directory, 'journal'), 'utf8'), /provenance=VERIFIED/);
	assert.equal(await readFile(join(directory, 'reserved'), 'utf8'), 'reserved\n');
	assert.equal(await readFile(join(directory, 'writes'), 'utf8'), 'called\n');
});

test('release helper requires verified run evidence on anonymous recovery', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'framekit-verify-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const helper = join(repository, '.agents/skills/verify-release/scripts/verify-release.sh');
	const sha = 'e'.repeat(40);
	await writeFile(join(directory, 'npm'), '#!/bin/sh\n[ "$1" = view ] || exit 1\necho "0.3.3"\n', { mode: 0o755 });
	await writeFile(join(directory, 'gh'), `#!/bin/sh
case "$*" in
  api*commits*) echo "$SHA" ;;
  api*ref/tags*) echo '{}' ;;
  "release view"*) printf '%s' "$RELEASE" ;;
  "run list"*"--commit"*) printf '%s' "$DIRECT" ;;
  # The matching recovery is on the next page after unrelated dispatches.
  "run list"*"--limit 30"*) echo 56 ;;
  "api --paginate repos/mock/project/actions/workflows/release.yml/runs?per_page=100"*"Resume pending release"*"Recovery resume-release v0.3.3 caller "*) echo 56; echo 42 ;;
  "run download"*)
    for dir in "$@"; do :; done
    mkdir -p "$dir"
    printf '%s' "$REPORT" > "$dir/provenance.json" ;;
  *) exit 12 ;;
esac
`, { mode: 0o755 });
	const report = { evidenceType: 'framekit-release-provenance', scope: 'artifact-only', releaseTag: 'v0.3.3',
		target: { commit: sha }, workflowRun: { databaseId: 42, checkedOutTagSha: sha }, nativePackagingResult: 'skipped',
		releaseReady: true, goNoGo: 'GO' };
	const run = (change = {}, assets: unknown[] = [], direct: unknown[] = []) => spawnSync('bash', [helper, 'mock/project', '0.3.3', '@morshoto/framekit'], {
		cwd: directory, encoding: 'utf8', env: { PATH: directory + ':' + process.env.PATH, SHA: sha, DIRECT: JSON.stringify(direct),
			RELEASE: JSON.stringify({ tagName: 'v0.3.3', targetCommitish: sha, isDraft: false, isPrerelease: false, assets }),
			REPORT: JSON.stringify({ ...report, ...change }) },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /PASS recovery_run=42/);
	assert.notEqual(run({ nativePackagingResult: 'success' }).status, 0);
	assert.notEqual(run({ workflowRun: { databaseId: 41, checkedOutTagSha: sha } }).status, 0);
	assert.notEqual(run({}, [{ name: 'old.zip' }]).status, 0);
	// A shared commit alone cannot identify a tag or a trusted dispatch.
	const rejectRecovery = { releaseReady: false };
	const direct = { workflowName: 'Release', status: 'completed', conclusion: 'success', headSha: sha };
	for (const [event, headBranch, accepted] of [
		['push', 'v0.3.3', true], ['push', 'v0.3.2', false],
		['workflow_dispatch', 'main', true], ['workflow_dispatch', 'other', false],
	] as const) {
		const attempt = run(rejectRecovery, [], [{ ...direct, event, headBranch, displayTitle: 'Release v0.3.3' }]);
		assert.equal(attempt.status, accepted ? 0 : 1, event + ' on ' + headBranch);
		if (!accepted) assert.match(attempt.stderr, /MISSING successful_release_workflow/);
	}
});

test('Claude bundles require explicit full release authorization and public readback', async t => {
	const { verifyDependencyNotices } = await import('../../../scripts/mcpb/build.mjs' as string);
	const root = await mkdtemp(join(tmpdir(), 'framekit-mcpb-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, 'node_modules/@fixture/example');
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@fixture/example', version: '1.0.0', license: 'Apache-2.0' }));
	await writeFile(join(directory, 'LICENSE'), 'License text');
	await writeFile(join(directory, 'NOTICE.txt'), 'Attribution');
	const inputs = { [join(directory, 'index.js')]: {} };
	const expected = '@fixture/example@1.0.0\nLicense text\nAttribution';
	verifyDependencyNotices(inputs, expected);
	for (const bad of ['', expected.replace('Attribution', ''), expected.replace('1.0.0', '0.9.0')]) {
		assert.throws(() => verifyDependencyNotices(inputs, bad), /MCPB.*THIRD-PARTY-NOTICES/);
	}
	const workflow = await readFile(resolve(repository, '.github/workflows/release.yml'), 'utf8');
	const consumer = await readFile(resolve(repository, '.github/action/consumer-runtime/action.yml'), 'utf8');
	assert.match(consumer, /run: node scripts\/mcpb\/check.mjs/);
	assert.match(workflow, /attach_mcpb:\s+description: [^\n]+\s+type: boolean\s+default: false/);
	const steps = workflow.split(/\n +- (?:name|uses):/).filter(step => step.includes('candidate-mcpb-') || step.includes('mcpb/check') || step.includes('artifacts.mjs mcpb-'));
	assert.equal(steps.length, 6);
	for (const step of steps) {
		assert.match(step, /if: inputs.attach_mcpb && inputs.release_tag == needs.resolve.outputs.tag && needs.resolve.outputs.scope == 'full' && inputs.mode != 'publish-npm'/);
	}
	assert.ok(workflow.indexOf('artifacts.mjs mcpb-attach') > workflow.indexOf('Attach checked native assets'));
	assert.ok(workflow.indexOf('artifacts.mjs mcpb-public') > workflow.indexOf('Publish GitHub release'));
});

test('npm distribution binds source instructions, dependencies and CC0 sample to the checkout', async t => {
	const { assertArtifactPackage } = await import('../../../.github/release/scope.mjs' as string);
	const root = await mkdtemp(join(tmpdir(), 'framekit-notices-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const manifest = JSON.parse(await readFile('package.json', 'utf8'));
	assert.equal(manifest.license, 'AGPL-3.0-only');
	for (const path of ['apps/cli', 'apps/mcp-server', 'packages/runtime', 'packages/testkit',
		'packages/headless-application', 'adapters/headless/typescript', 'adapters/final-cut/typescript']) {
		assert.equal(JSON.parse(await readFile(path + '/package.json', 'utf8')).license, manifest.license, path);
	}
	for (const path of ['README.md', 'README.ja.md']) {
		const guide = await readFile(path, 'utf8');
		assert.ok(guide.includes(manifest.license) && guide.includes('dist-package/SOURCE.txt'), path);
	}
	const sample = await readFile('apps/docs/public/images/first-video-cc0-output.mp4');
	const notice = await readFile('examples/first-edit/manifest.json');
	const files: Record<string, string | Buffer> = {
		'package.json': JSON.stringify({ ...manifest, gitHead: sha }),
		LICENSE: await readFile('LICENSE'),
		NOTICE: await readFile('NOTICE'),
		'bin/framekit.mjs': '',
		'dist-package/apps/mcp-server/src/main.js': '',
		'dist-package/apps/mcp-server/src/build-identity.json': JSON.stringify({ schemaVersion: 1, version: manifest.version, commit: sha }),
		'dist-package/first-edit/sample.mp4': sample,
		'dist-package/first-edit/manifest.json': notice,
		'dist-package/SOURCE.txt': `https://github.com/morshoto/framekit/tree/${sha}\npnpm install --frozen-lockfile\npnpm run build:package\n`,
	};
	async function check(changes: Record<string, string | null>) {
		const archive = join(root, 'candidate.tgz');
		for (const [name, data] of Object.entries({ ...files, ...changes })) {
			const path = join(root, 'package', name);
			await mkdir(dirname(path), { recursive: true });
			if (data === null) await rm(path, { force: true });
			else await writeFile(path, data);
		}
		const names = Object.keys(files).filter(name => changes[name] !== null).map(name => 'package/' + name);
		assert.equal(spawnSync('tar', ['-czf', archive, ...names], { cwd: root }).status, 0);
		assertArtifactPackage(archive, 'v' + manifest.version, sha);
	}
	await check({});
	for (const name of ['LICENSE', 'NOTICE']) {
		for (const value of [null, 'stale']) await assert.rejects(check({ [name]: value }), new RegExp('npm.*' + name));
	}
	await assert.rejects(check({ 'dist-package/SOURCE.txt': 'main' }), /npm.*SOURCE/);
	await assert.rejects(check({ 'dist-package/first-edit/manifest.json': null }), /npm.*CC0/);
	await assert.rejects(check({ 'dist-package/first-edit/manifest.json': '{}' }), /npm.*CC0/);
	await assert.rejects(check({ 'dist-package/first-edit/sample.mp4': 'other' }), /npm.*sample/);
	await assert.rejects(check({ 'package.json': JSON.stringify({ ...manifest, gitHead: sha, dependencies: {} }) }), /npm.*dependencies/);
	await assert.rejects(check({ 'package.json': JSON.stringify({ ...manifest, gitHead: sha, license: 'MIT' }) }), /npm.*license/);
});
