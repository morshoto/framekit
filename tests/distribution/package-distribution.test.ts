import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { exec, packageArtifact, repository } from "./package-artifact-helper.js";

test("development checkout launcher prefers source over a stale dist package", async t => {
  const root = await mkdtemp(join(os.tmpdir(), 'framekit-launcher-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'apps/cli/src'), { recursive: true });
  await mkdir(join(root, 'dist-package/apps/cli/src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
  const launcher = join(root, 'bin/framekit.mjs');
  await copyFile(join(repository, 'bin/framekit.mjs'), launcher);
  const source = join(root, 'apps/cli/src/main.ts');
  const packaged = join(root, 'dist-package/apps/cli/src/main.js');
  await writeFile(source, `console.log('SOURCE:' + JSON.stringify(process.argv.slice(2))); process.exitCode = Number(process.env.CLI_EXIT ?? 0);`);
  await writeFile(packaged, `console.log('PACKAGED:' + JSON.stringify(process.argv.slice(2))); process.exitCode = Number(process.env.CLI_EXIT ?? 0);`);
  const run = () => exec(process.execPath, [launcher, 'help', 'argument with spaces'], { cwd: root, env: { ...process.env, CLI_EXIT: '0' } });
  const assertSource = async () => assert.equal((await run()).stdout.trim(), 'SOURCE:["help","argument with spaces"]');
  await assertSource();
  await assert.rejects(exec(process.execPath, [launcher], { cwd: root, env: { ...process.env, CLI_EXIT: '23' } }), (error: any) => error.code === 23);
  // Kill a precedence mutant using the same observable assertion.
  const correct = await readFile(launcher, 'utf8');
  await writeFile(launcher, `import { spawn } from 'node:child_process';
    import { fileURLToPath } from 'node:url';
    // Intentional regression: always select stale packaged output.
    const stale = fileURLToPath(new URL('../dist-package/apps/cli/src/main.js', import.meta.url));
    const child = spawn(process.execPath, [stale, ...process.argv.slice(2)], { stdio: 'inherit' });
    child.once('exit', code => { process.exitCode = code ?? 1; });`);
  await assert.rejects(assertSource(), /PACKAGED/);
  await writeFile(launcher, correct);
  await rm(source);
  assert.equal((await run()).stdout.trim(), 'PACKAGED:["help","argument with spaces"]');
  await assert.rejects(exec(process.execPath, [launcher], { cwd: root, env: { ...process.env, CLI_EXIT: '24' } }), (error: any) => error.code === 24);
  await rm(packaged);
  await assert.rejects(run(), (error: any) => error.code !== 0 && /ERR_MODULE_NOT_FOUND/.test(error.stderr));
});

test("published package contains the runnable Framekit CLI and MCP sources", async () => {
  const manifest = JSON.parse(await readFile(resolve(repository, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
    private?: boolean;
    bin?: Record<string, string>;
    exports?: Record<string, unknown>;
    dependencies?: Record<string, string>;
    files?: string[];
    scripts?: Record<string, string>;
  };

  assert.equal(manifest.name, "@morshoto/framekit");
  assert.equal(manifest.private, false);
  assert.equal(manifest.bin?.framekit, "./bin/framekit.mjs");
  assert.deepEqual(manifest.exports, {
    "./bin/framekit.mjs": "./bin/framekit.mjs",
    "./fcpxml": {
      types: "./dist-package/adapters/final-cut/typescript/src/documents.d.ts",
      import: "./dist-package/adapters/final-cut/typescript/src/documents.js",
    },
  });
  assert.equal(manifest.dependencies?.tsx, undefined, "published CLI must not depend on the development loader");
  assert.deepEqual(manifest.files, ["bin", "dist-package"]);
  assert.equal(manifest.scripts?.prepack, "pnpm run build:package");
  assert.match(manifest.scripts?.["build:package"] ?? "", /write-package-build-identity\.ts/);

  const packed = await packageArtifact();
  const paths = packed.files.map((file) => file.path);
  for (const requiredPath of [
    "bin/framekit.mjs",
    "dist-package/apps/cli/src/main.js",
    "dist-package/apps/cli/src/star-prompt.js",
    "dist-package/packages/runtime/src/star-prompt/store.js",
    "dist-package/apps/mcp-server/src/main.js",
    "dist-package/apps/mcp-server/src/build-identity.json",
    "dist-package/apps/mcp-server/runtime/speech-analyzer-wrapper.mjs",
    "dist-package/apps/mcp-server/runtime/whisper-speech-backend.py",
    "dist-package/apps/mcp-server/runtime/ffmpeg-audio-backend.py",
    "dist-package/apps/mcp-server/runtime/local-visual-backend.py",
    "dist-package/apps/mcp-server/runtime/yamnet-music.py",
    "dist-package/packages/runtime/src/index.js",
    "dist-package/adapters/final-cut/typescript/src/index.js",
    "dist-package/adapters/final-cut/typescript/src/documents.js",
    "dist-package/adapters/final-cut/typescript/src/documents.d.ts",
  ]) {
    assert.ok(paths.includes(requiredPath), `${requiredPath} must be included in the npm package`);
  }
  for (const executable of [
    "dist-package/apps/mcp-server/runtime/speech-analyzer-wrapper.mjs",
    "dist-package/apps/mcp-server/runtime/whisper-speech-backend.py",
    "dist-package/apps/mcp-server/runtime/ffmpeg-audio-backend.py",
    "dist-package/apps/mcp-server/runtime/local-visual-backend.py",
  ]) {
    const packedFile = packed.files.find(({ path }) => path === executable);
    assert.ok(packedFile && (packedFile.mode & 0o111) !== 0, `${executable} must remain executable in the package`);
  }
  assert.equal(paths.some((path) => path.startsWith("tests/")), false);
  assert.equal(paths.some((path) => path.startsWith("adapters/final-cut/swift-bridge/")), false);

  const identity = JSON.parse(await readFile(
    resolve(repository, "dist-package/apps/mcp-server/src/build-identity.json"),
    "utf8",
  )) as { version?: string; commit?: string };
  assert.equal(identity.version, manifest.version);
  assert.match(identity.commit ?? "", /^[0-9a-f]{40}$/);
});
