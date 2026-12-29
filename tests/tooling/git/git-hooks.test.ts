import assert from 'node:assert/strict';
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { access, constants, stat } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { basename, dirname, resolve } from 'node:path';
import {
	hasNativeChanges,
	isNativePath,
} from '../../../scripts/staged-native-changes.mjs';
import { installHooks } from '../../../scripts/install-git-hooks.mjs';
import { finalCutMcpEnvironment } from '../../support/final-cut/test-environment.js';

const exec = promisify(execFile);
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const cleanGitEnvironment = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function git(directory: string, args: string[]) {
	return exec('git', args, { cwd: directory, env: cleanGitEnvironment });
}

test('native staged-path detection covers Swift, Xcode, and toolchain files only', () => {
	assert.equal(
		isNativePath(
			'adapters/final-cut/swift-bridge/FinalCutWorkflowExtension.swift',
		),
		true,
	);
	assert.equal(
		isNativePath(
			'adapters/final-cut/swift-bridge/FramekitFinalCutWorkflow.xcodeproj/project.pbxproj',
		),
		true,
	);
	assert.equal(isNativePath('nix/xcode-version.json'), true);
	assert.equal(
		isNativePath('adapters/final-cut/typescript/src/native.ts'),
		false,
	);
	assert.equal(isNativePath('packages/runtime/src/runtime.ts'), false);
	assert.equal(
		hasNativeChanges(['README.md', 'apps/mcp-server/src/server.ts']),
		false,
	);
	assert.equal(
		hasNativeChanges(['README.md', 'nix/xcode-version.json']),
		true,
	);
});

test('hook installer configures a temporary repository idempotently', async () => {
	const directory = await mkdtemp(join(os.tmpdir(), 'framekit-hooks-'));
	await mkdir(join(directory, '.githooks'), { recursive: true });
	const hookPath = join(directory, '.githooks', 'pre-commit');
	await writeFile(hookPath, '#!/bin/sh\nexit 0\n');
	await chmod(hookPath, 0o755);
	await git(directory, ['init', '--quiet']);

	const first = installHooks(directory);
	const second = installHooks(directory);
	assert.equal(first.hooksPath, '.githooks');
	assert.equal(second.hookPath, hookPath);
	assert.equal(
		(
			await git(directory, ['config', '--get', 'core.hooksPath'])
		).stdout.trim(),
		'.githooks',
	);
	await access(hookPath, constants.X_OK);
	assert.notEqual((await stat(hookPath)).mode & 0o111, 0);
});

test('hook installer isolates Git config for linked worktrees', async () => {
	const directory = await mkdtemp(
		join(os.tmpdir(), 'framekit-worktree-config-'),
	);
	await mkdir(join(directory, '.githooks'), { recursive: true });
	const hookPath = join(directory, '.githooks', 'pre-commit');
	await writeFile(hookPath, '#!/bin/sh\nexit 0\n');
	await chmod(hookPath, 0o755);
	await git(directory, ['init', '--quiet']);
	await git(directory, ['config', 'user.email', 'test@example.com']);
	await git(directory, ['config', 'user.name', 'Framekit Test']);
	await writeFile(join(directory, 'README.md'), 'test\n');
	await git(directory, ['add', 'README.md']);
	await git(directory, ['commit', '--quiet', '-m', 'init']);

	installHooks(directory);

	assert.equal(
		(
			await git(directory, [
				'config',
				'--get',
				'extensions.worktreeConfig',
			])
		).stdout.trim(),
		'true',
	);
	assert.equal(
		(
			await git(directory, ['config', '--worktree', '--get', 'core.bare'])
		).stdout.trim(),
		'false',
	);
	assert.equal(
		(
			await git(directory, [
				'config',
				'--worktree',
				'--get',
				'core.hooksPath',
			])
		).stdout.trim(),
		'.githooks',
	);

	const linkedWorktree = `${directory}-linked`;
	const linkedBranch = `linked-${basename(directory)}`;
	await git(directory, [
		'worktree',
		'add',
		'--quiet',
		linkedWorktree,
		'-b',
		linkedBranch,
	]);
	try {
		await git(linkedWorktree, ['config', 'core.bare', 'true']);
		assert.equal(
			(
				await git(directory, ['rev-parse', '--is-bare-repository'])
			).stdout.trim(),
			'false',
		);
	} finally {
		await git(directory, ['worktree', 'remove', '--force', linkedWorktree]);
	}
});

test('pre-commit hook is executable and shell-valid', async () => {
	const hookPath = join(repository, '.githooks', 'pre-commit');
	await access(hookPath, constants.X_OK);
	assert.notEqual((await stat(hookPath)).mode & 0o111, 0);
	await exec('bash', ['-n', hookPath]);
});

async function executeHook(t: test.TestContext, fail = '') {
	const root = await mkdtemp(join(os.tmpdir(), 'framekit-hook-execution-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, '.githooks'));
	await mkdir(join(root, 'bin'));
	await writeFile(
		join(root, '.githooks/pre-commit'),
		await readFile(join(repository, '.githooks/pre-commit')),
	);
	await writeFile(
		join(root, 'package.json'),
		await readFile(join(repository, 'package.json')),
	);
	await git(root, ['init', '--quiet']);
	const tool = `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const version = JSON.parse(readFileSync('package.json', 'utf8')).packageManager.slice(5);
if (args[0] === '-p') console.log(args[1] === 'process.versions.node' ? process.versions.node : version);
else if (args[0] === '--version') console.log(version);
else if (args[0] === 'scripts/staged-native-changes.mjs') console.log('false');
else {
  const command = (process.argv[1].endsWith('/pnpm') ? 'pnpm' : 'node') + ' ' + args.join(' ');
  const safety = Object.fromEntries(['FRAMEKIT_EDITOR', 'FRAMEKIT_COMMIT_VALIDATION', 'FRAMEKIT_FINAL_CUT_HEADLESS', 'FRAMEKIT_FINAL_CUT_NATIVE_WRITES', 'FRAMEKIT_AUTO_CONNECT'].map(key => [key, process.env[key]]));
  appendFileSync('commands.jsonl', JSON.stringify({command, safety}) + '\\n');
  if (command === process.env.FAIL_STEP) { console.error('CONTROLLED_FAILURE'); process.exitCode = 17; }
}
`;
	for (const name of ['node', 'pnpm']) {
		await writeFile(join(root, 'bin', name), tool);
		await chmod(join(root, 'bin', name), 0o755);
	}
	// The temporary package must use ESM for the controlled executable tools.
	const manifest = JSON.parse(
		await readFile(join(root, 'package.json'), 'utf8'),
	);
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ ...manifest, type: 'module' }),
	);
	let result: { stdout: string; stderr: string; code?: number };
	try {
		result = await exec('/bin/bash', ['.githooks/pre-commit'], {
			cwd: root,
			env: {
				...cleanGitEnvironment,
				PATH: join(root, 'bin') + ':' + process.env.PATH,
				NO_COLOR: '1',
				TERM: 'xterm',
				FAIL_STEP: fail,
				FRAMEKIT_EDITOR: 'final-cut-live',
				FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '1',
				FRAMEKIT_FINAL_CUT_HEADLESS: '0',
				FRAMEKIT_AUTO_CONNECT: '1',
			},
		});
	} catch (error) {
		result = error as any;
	}
	const commands = (await readFile(join(root, 'commands.jsonl'), 'utf8'))
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	return { result, commands };
}

test('pre-commit hook presents grouped validation stages and failure diagnostics', async (t) => {
	const { result, commands } = await executeHook(t);
	assert.equal(result.code, undefined);
	assert.deepEqual(
		commands.map((entry) => entry.command),
		[
			'node scripts/check-git-config.mjs',
			'pnpm run format:staged',
			'node scripts/check-staged-content.mjs',
			'pnpm run build',
			'pnpm run test',
			'pnpm run check:boundaries',
		],
	);
	assert.match(result.stdout, /#1 \[1\/6\]/);
	assert.match(result.stdout, /Framekit pre-commit checks passed/);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/\u001b\[/,
		'NO_COLOR disables terminal escapes',
	);
	const failure = await executeHook(t, 'pnpm run build');
	assert.equal(failure.result.code, 17);
	assert.match(
		failure.result.stderr,
		/build failed[\s\S]*CONTROLLED_FAILURE/,
	);
	assert.equal(
		failure.commands.some((entry) => entry.command === 'pnpm run test'),
		false,
	);
});

test('Git configuration guard is available as a developer command', async () => {
	const manifest = JSON.parse(
		await readFile(join(repository, 'package.json'), 'utf8'),
	) as {
		scripts?: Record<string, string>;
	};
	assert.equal(
		manifest.scripts?.['check:git-config'],
		'node scripts/check-git-config.mjs',
	);
});

test('pre-commit hook animates only in color-capable terminals', async () => {
	const hook = await readFile(
		join(repository, '.githooks', 'pre-commit'),
		'utf8',
	);
	assert.match(hook, /-t 1 && -t 2/);
	assert.match(hook, /NO_COLOR/);
	assert.match(hook, /spinner_frames=/);
	assert.match(hook, /kill -0/);
	assert.match(hook, /sleep 0\.08/);
	assert.match(hook, /\\r\\033\[2K/);
});

test('pinned pnpm self-management is already recorded in the lockfile', async () => {
	const manifest = JSON.parse(
		await readFile(join(repository, 'package.json'), 'utf8'),
	) as { packageManager?: string };
	const version = manifest.packageManager?.replace(/^pnpm@/, '');
	assert.ok(version);
	const lockfile = await readFile(join(repository, 'pnpm-lock.yaml'), 'utf8');
	const escapedVersion = version.replaceAll('.', '\\.');
	assert.match(
		lockfile,
		new RegExp(
			`(?:^|\\n)\\s+pnpm:\\n\\s+specifier: ${escapedVersion}\\n\\s+version: ${escapedVersion}`,
		),
	);
	assert.match(lockfile, new RegExp(`(?:^|\\n)\\s+pnpm@${escapedVersion}:`));
	assert.match(
		lockfile,
		new RegExp(`[\'\"]@pnpm/exe(?:\\.[^\'\"]+)?@${escapedVersion}[\'\"]`),
	);
});

test('pre-commit hook forces headless fixture validation', async (t) => {
	const { commands } = await executeHook(t);
	for (const entry of commands)
		assert.deepEqual(entry.safety, {
			FRAMEKIT_EDITOR: 'fixture',
			FRAMEKIT_COMMIT_VALIDATION: '1',
			FRAMEKIT_FINAL_CUT_HEADLESS: '1',
			FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '0',
			FRAMEKIT_AUTO_CONNECT: '0',
		});

	const environment = finalCutMcpEnvironment({
		FRAMEKIT_COMMIT_VALIDATION: '1',
		FRAMEKIT_EDITOR: 'fixture',
		FRAMEKIT_FINAL_CUT_HEADLESS: '0',
		FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '1',
	});
	assert.equal(environment.FRAMEKIT_EDITOR, 'final-cut-live');
	assert.equal(environment.FRAMEKIT_FINAL_CUT_HEADLESS, '1');
	assert.equal(environment.FRAMEKIT_AUTO_CONNECT, '0');
	assert.equal(environment.FRAMEKIT_FINAL_CUT_NATIVE_WRITES, '0');

	assert.throws(
		() =>
			finalCutMcpEnvironment({
				FRAMEKIT_COMMIT_VALIDATION: '0',
				FRAMEKIT_FINAL_CUT_HEADLESS: '1',
				FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '0',
			}),
		/TEST_ISOLATION_REQUIRED/,
	);
});

test('Final Cut MCP test environment requires isolated state', () => {
	assert.throws(
		() => finalCutMcpEnvironment({ FRAMEKIT_TEST_STATE_DIR: '' }),
		/TEST_ISOLATION_REQUIRED/,
	);
	assert.throws(
		() =>
			finalCutMcpEnvironment({
				FRAMEKIT_STATE_DIR:
					process.env.FRAMEKIT_TEST_ORIGINAL_HOME ?? '/',
			}),
		/TEST_ISOLATION_REQUIRED/,
	);
});

test('Final Cut MCP test state cannot escape through a symlink', async (t) => {
	if (process.platform === 'win32') {
		t.skip(
			'requires directory symlink privileges; run on POSIX or privileged Windows',
		);
		return;
	}
	const root = await mkdtemp('/tmp/framekit-isolation-test-');
	try {
		const outside = join(root, 'outside');
		await symlink('/', outside);
		assert.throws(
			() =>
				finalCutMcpEnvironment({
					FRAMEKIT_COMMIT_VALIDATION: '1',
					FRAMEKIT_TEST_STATE_DIR: root,
					FRAMEKIT_STATE_DIR: outside,
				}),
			/TEST_ISOLATION_REQUIRED/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('Prettier rejects unformatted changes and preserves unstaged edits', async (t) => {
	const cwd = await mkdtemp(join(os.tmpdir(), 'framekit-format-'));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await git(cwd, ['init', '-q']);
	for (const name of [
		'.prettierrc.json',
		'.prettierignore',
		'.gitignore',
		'package.json',
	]) {
		await writeFile(
			join(cwd, name),
			await readFile(join(repository, name)),
		);
	}
	const file = 'partial file.ts';
	const source =
		'export const value="staged"\n\n// 1\n// 2\n// 3\n// 4\nexport const other = 2;\n';
	await writeFile(join(cwd, file), source.replace('staged', 'base'));
	await git(cwd, ['add', '.']);
	await git(cwd, [
		'-c',
		'core.hooksPath=/dev/null',
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.invalid',
		'commit',
		'--no-gpg-sign',
		'-qm',
		'base',
	]);
	await writeFile(join(cwd, file), source);
	await git(cwd, ['add', file]);
	await writeFile(join(cwd, file), source.replace('other = 2', 'other = 3'));
	const bin = join(repository, 'node_modules', '.bin');
	const options = {
		cwd,
		env: { ...cleanGitEnvironment, PATH: bin + ':' + process.env.PATH },
	};
	const check = () =>
		exec(
			process.execPath,
			[join(repository, 'scripts/check-format.mjs'), 'HEAD'],
			options,
		);
	await assert.rejects(check(), /partial file\.ts/);
	await exec(join(bin, 'lint-staged'), ['--config', 'package.json'], options);
	const staged = (await git(cwd, ['show', ':' + file])).stdout;
	assert.equal(staged, source.replace('value="staged"', "value = 'staged';"));
	assert.equal(
		await readFile(join(cwd, file), 'utf8'),
		staged.replace('other = 2', 'other = 3'),
	);
	await check();
});
