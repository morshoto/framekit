import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, link, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { checkScriptReferences } from "../../../scripts/check-script-references.mjs";

const repository = resolve(process.cwd());

test("package, workflow, and documentation script references resolve", async () => {
  assert.deepEqual(await checkScriptReferences(repository), []);
  const packageJson = JSON.parse(await readFile(resolve(repository, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const workflow = await readFile(resolve(repository, ".github/workflows/ci.yml"), "utf8");
  const lintAction = await readFile(resolve(repository, ".github/action/lint-static/action.yml"), "utf8");
  assert.equal(packageJson.scripts?.["check:scripts"], "node scripts/check-script-references.mjs");
  assert.match(workflow, /\.github\/action\/lint-static/);
  assert.match(lintAction, /run: pnpm run check:scripts/);
});

test("reports missing package commands, workflow commands, links, and executables", async () => {
  const root = await mkdtemp(join(tmpdir(), "framekit-script-references-"));
  try {
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await mkdir(join(root, ".github/action/fixture"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "tests"), { recursive: true });
    await mkdir(join(root, 'scripts'));
    await writeFile(join(root, 'scripts/runner.mjs'), '');
    await writeFile(join(root, "package.json"), JSON.stringify({
      scripts: {
        broken: "node scripts/missing-command.mjs",
        direct: "./scripts/missing-direct-command.sh",
        focused: "node scripts/runner.mjs --file tests/missing.test.ts",
      },
      bin: { framekit: "./bin/missing-executable.mjs" },
    }));
    await writeFile(join(root, ".github/workflows/ci.yml"), "steps:\n  - run: node scripts/missing-workflow.mjs\n  - run: ./scripts/missing-direct-workflow.sh\n");
    await writeFile(join(root, ".github/action/fixture/action.yml"), "runs:\n  using: composite\n  steps:\n    - run: node scripts/missing-action.mjs\n");
    await writeFile(join(root, "CONTRIBUTING.md"), "Run `node scripts/missing-contributing-command.mjs`.\n");
    await writeFile(join(root, "docs/testing.md"), "[missing](../scripts/missing-link.mjs)\n\nRun `node scripts/missing-doc-command.mjs`.\n");
    await writeFile(join(root, "tests/README.md"), "Run `node scripts/missing-test-command.mjs`.\n");

    assert.deepEqual(await checkScriptReferences(root), [
      ".github/action/fixture/action.yml runs missing script scripts/missing-action.mjs",
      ".github/workflows/ci.yml runs missing script scripts/missing-direct-workflow.sh",
      ".github/workflows/ci.yml runs missing script scripts/missing-workflow.mjs",
      "CONTRIBUTING.md runs missing script scripts/missing-contributing-command.mjs",
      "docs/testing.md links to missing script ../scripts/missing-link.mjs",
      "docs/testing.md runs missing script scripts/missing-doc-command.mjs",
      "package.json bin.framekit points to missing executable bin/missing-executable.mjs",
      "package.json scripts.broken runs missing script scripts/missing-command.mjs",
      "package.json scripts.direct runs missing script scripts/missing-direct-command.sh",
      "package.json scripts.focused runs missing script tests/missing.test.ts",
      "tests/README.md runs missing script scripts/missing-test-command.mjs",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release scripts have a responsibility owner and retain old entrypoints", async () => {
  const packageJson = JSON.parse(await readFile(resolve(repository, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const legacyRunner = await readFile(resolve(repository, "scripts/run-release-gate.ts"), "utf8");
  const legacyArguments = await readFile(resolve(repository, "scripts/run-release-gate-args.ts"), "utf8");
  const implementation = await readFile(resolve(repository, "scripts/release/run-release-gate.ts"), "utf8");

  assert.equal(packageJson.scripts?.["release-gate"], "tsx scripts/release/run-release-gate.ts");
  assert.match(legacyRunner, /\.\/release\/run-release-gate\.js/);
  assert.match(legacyArguments, /\.\/release\/run-release-gate-args\.js/);
  assert.match(implementation, /runRepositoryChecks/);
});

test("legacy release runner reaches argument validation before running checks", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-release-gate.ts", "--invalid"], {
    cwd: repository,
    encoding: "utf8",
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /USAGE: only --output-dir, --headed-evidence-dir, and --headed-candidate-commit are supported/);
});

test("speech analyzers belong to the MCP app and ship in the clean package", async () => {
  const packageJson = JSON.parse(await readFile(resolve(repository, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const wrapper = await readFile(resolve(repository, "scripts/speech-analyzer-wrapper.mjs"), "utf8");
  const backend = await readFile(resolve(repository, "scripts/whisper-speech-backend.py"), "utf8");
  const packageCopy = await readFile(resolve(repository, "scripts/build/copy-package-runtime-assets.mjs"), "utf8");
  const distributionTest = await readFile(resolve(repository, "tests/distribution/package-distribution.test.ts"), "utf8");

  assert.match(wrapper, /apps\/mcp-server\/runtime\/speech-analyzer-wrapper\.mjs/);
  assert.match(backend, /"apps" \/ "mcp-server" \/ "runtime" \/ "whisper-speech-backend\.py"/);
  assert.match(packageJson.scripts?.["build:package"] ?? "", /copy-package-runtime-assets\.mjs/);
  assert.match(packageCopy, /apps\/mcp-server\/runtime/);
  assert.match(distributionTest, /dist-package\/apps\/mcp-server\/runtime\/speech-analyzer-wrapper\.mjs/);
  assert.match(distributionTest, /dist-package\/apps\/mcp-server\/runtime\/whisper-speech-backend\.py/);
});

test("package output modes keep the same npm archive across build masks", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "framekit-pack-modes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = "scripts/build/copy-package-runtime-assets.mjs";
  for (const dir of ["scripts/build", "apps/mcp-server/runtime", "apps/docs/public/images",
    "examples/first-edit", "dist-package/apps/mcp-server/src"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await copyFile(join(repository, script), join(root, script));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "pack-modes", version: "1.0.0", files: ["dist-package"] }));
  for (const path of ["apps/docs/public/images/first-video-cc0-output.mp4", "examples/first-edit/manifest.json",
    "examples/first-edit/run.mjs", "examples/first-edit/verify.mjs", "apps/mcp-server/runtime/speech-analyzer-wrapper.mjs",
    "apps/mcp-server/runtime/whisper-speech-backend.py", "apps/mcp-server/runtime/ffmpeg-audio-backend.py"]) {
    await writeFile(join(root, path), "fixture");
  }
  const pack = async (mask: number) => {
    for (const path of ["SOURCE.txt", "runtime-files.json", "apps/mcp-server/src/main.js",
      "apps/mcp-server/src/main.d.ts", "apps/mcp-server/src/build-identity.json"]) {
      const file = join(root, "dist-package", path);
      await writeFile(file, "generated");
      await chmod(file, 0o666 & ~mask);
    }
    const build = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    assert.equal((await stat(join(root, "dist-package/apps/mcp-server/src/main.js"))).mode & 0o777, 0o644);
    const wrapper = join(root, "dist-package/apps/mcp-server/runtime/speech-analyzer-wrapper.mjs");
    assert.equal((await stat(wrapper)).mode & 0o777, 0o755);
    const result = spawnSync("npm", ["pack", "--ignore-scripts", "--silent"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return readFile(join(root, result.stdout.trim()));
  };
  const standard = await pack(0o022);
  const restricted = await pack(0o077);
  assert.ok(standard.equals(restricted), "different package bytes for identical generated files");

  const outside = join(root, "outside.js");
  await writeFile(outside, "private", { mode: 0o600 });
  await link(outside, join(root, "dist-package/apps/mcp-server/src/linked.js"));
  const linked = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.notEqual(linked.status, 0);
  assert.match(linked.stderr, /hard links/);
  assert.equal((await stat(outside)).mode & 0o777, 0o600);
});
